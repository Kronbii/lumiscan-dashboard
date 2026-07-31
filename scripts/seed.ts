/*
  Showcase seed for the LumiScan dashboard.

  Builds one complete, internally consistent clinic — Cedrus Dermatology Clinic
  in Beirut — so every screen has something real to show: a census with genuine
  worklists, lesion series that visibly evolve, dermoscopic imagery generated
  from each scan's own recorded metrics, management plans at every stage, and
  pre-generated AI narratives keyed to the exact payload the app would send, so
  the insight buttons resolve from cache instead of calling the API.

  Destructive and idempotent: it clears clinical data first, then rebuilds it.
  Run with: pnpm seed
*/

import { createHash } from "node:crypto";
import { CreateBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { env } from "@/env";
import type {
  BodyRegion,
  BodySide,
  ClassificationLabel,
  InsightKind,
  ManagementStatus,
  MetricsScale,
  ScanSource,
  UserRole,
} from "@/lib/enums";
import { formatLesionSite } from "@/lib/utils";
import type { ScanMetrics } from "@/lib/schemas/metrics";
import { db, sql } from "@/server/db/client";
import {
  aiInsights,
  devices,
  lesions as lesionTable,
  managementNotes,
  managementPlans,
  memberships,
  organizations,
  patients as patientTable,
  scans as scanTable,
  users,
} from "@/server/db/schema";
import {
  upsertMembership,
  upsertOrganization,
  upsertUser,
} from "@/server/db/system-repo";
import { repo } from "@/server/db/scoped-repo";
import type { OrgContext } from "@/server/auth/org-context";
import { buildDeidentifiedPayload, inputHash } from "@/server/ai/deidentify";
import { PROMPT_VERSION } from "@/server/ai/prompts";
import { patientService } from "@/server/services/patient";
import { lesionService } from "@/server/services/lesion";
import { managementService } from "@/server/services/management";
import { deviceService } from "@/server/services/device";
import { createFinalizedScan } from "@/server/services/scan-write";
import {
  encodeDermoscopyHint,
  renderDermoscopyImage,
  type RiskLabel,
} from "@/server/storage/dermoscopy";

/* -------------------------------------------------------------------------- */
/* Identity                                                                   */
/* -------------------------------------------------------------------------- */

const CLINIC = {
  clerkOrgId: "prototype_org",
  name: "Cedrus Dermatology Clinic",
  slug: "cedrus-dermatology",
};

type StaffKey = "owner" | "chalhoub" | "sfeir" | "nurse" | "nurse2" | "admin";

const STAFF: Array<{
  key: StaffKey;
  clerkUserId: string;
  displayName: string;
  email: string;
  role: UserRole;
  /** Staggered so the roster reads like a clinic that grew, not a bulk import. */
  joinedDaysAgo: number;
}> = [
  {
    key: "owner",
    clerkUserId: "prototype_user",
    displayName: "Dr. Rania Haddad",
    email: "r.haddad@cedrusderm.lb",
    role: "OWNER",
    joinedDaysAgo: 820,
  },
  {
    key: "chalhoub",
    clerkUserId: "persona_doctor",
    displayName: "Dr. Karim Chalhoub",
    email: "k.chalhoub@cedrusderm.lb",
    role: "DOCTOR",
    joinedDaysAgo: 655,
  },
  {
    key: "sfeir",
    clerkUserId: "persona_doctor_2",
    displayName: "Dr. Elie Sfeir",
    email: "e.sfeir@cedrusderm.lb",
    role: "DOCTOR",
    joinedDaysAgo: 300,
  },
  {
    key: "nurse",
    clerkUserId: "persona_nurse",
    displayName: "Nour Abou Jaoudé, RN",
    email: "n.aboujaoude@cedrusderm.lb",
    role: "NURSE",
    joinedDaysAgo: 540,
  },
  {
    key: "nurse2",
    clerkUserId: "persona_nurse_2",
    displayName: "Yara Chammas, RN",
    email: "y.chammas@cedrusderm.lb",
    role: "NURSE",
    joinedDaysAgo: 180,
  },
  {
    key: "admin",
    clerkUserId: "persona_admin",
    displayName: "Zeina Bou Khalil",
    email: "z.boukhalil@cedrusderm.lb",
    role: "ADMIN",
    joinedDaysAgo: 470,
  },
];

const DEVICES = [
  { name: "Exam Room 1 · Dermatoscope", serial: "LSK-BEY-0417", revoked: false, registeredDaysAgo: 430 },
  { name: "Exam Room 2 · Dermatoscope", serial: "LSK-BEY-0418", revoked: false, registeredDaysAgo: 195 },
  { name: "Mobile cart (retired)", serial: "LSK-BEY-0291", revoked: true, registeredDaysAgo: 690 },
];

/* -------------------------------------------------------------------------- */
/* Dataset shape                                                              */
/* -------------------------------------------------------------------------- */

type Archetype =
  | "stable-benign"
  | "slow-growth"
  | "escalating"
  | "plateau-suspicious"
  | "improving"
  | "post-excision"
  | "inconclusive"
  | "baseline-only";

type LesionSpec = {
  region: BodyRegion;
  side: BodySide;
  note: string;
  description: string;
  archetype: Archetype;
  /** Scans in the series. */
  count: number;
  /** Diameter (mm) at the first capture, and at the last where it grows. */
  start: number;
  end?: number;
  /** Days since the most recent capture, and the span the series covers. */
  lastDaysAgo: number;
  spanDays: number;
  /** MALIGNANT only ever appears at the end of an escalating series. */
  endLabel?: ClassificationLabel;
  source?: "MANUAL" | "DEVICE" | "MIXED";
  plan?: {
    status: ManagementStatus;
    /** Negative = overdue. Omit for no recall date. */
    reviewInDays?: number;
    intervalDays?: number;
    notes?: Array<{ daysAgo: number; author: StaffKey; body: string }>;
  };
  /** Re-anchor the baseline away from the first capture (post-excision). */
  baselineIndex?: number;
  /** Extra wide-field clinical photo alongside the dermoscopic capture. */
  clinicalPhotoOnLast?: boolean;
};

type PatientSpec = {
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  mrn: string;
  email: string;
  phone: string;
  address: string;
  notes: string;
  registeredDaysAgo: number;
  lesions: LesionSpec[];
};

const PATIENTS: PatientSpec[] = [
  {
    firstName: "Georges",
    lastName: "Saliba",
    dateOfBirth: "1965-03-14",
    mrn: "CDX-1041",
    email: "g.saliba@idm.net.lb",
    phone: "+961 3 412 908",
    address: "Rue Gouraud, Gemmayzeh, Beirut",
    notes:
      "Fitzpatrick III. Construction site supervisor — heavy cumulative UV exposure, works outdoors year-round. Father treated for melanoma at 61. Enrolled in the annual full-body mole check.",
    registeredDaysAgo: 640,
    lesions: [
      {
        region: "UPPER_BACK",
        side: "LEFT",
        note: "4 cm inferior to the spine of the left scapula",
        description:
          "Pigmented lesion first photographed at the 2024 annual review. Patient reports it has darkened and 'spread out' since the spring.",
        archetype: "escalating",
        count: 5,
        start: 4.1,
        end: 9.6,
        endLabel: "MALIGNANT",
        lastDaysAgo: 6,
        spanDays: 430,
        source: "MIXED",
        clinicalPhotoOnLast: true,
        plan: {
          status: "BIOPSY_RECOMMENDED",
          reviewInDays: -4,
          intervalDays: 30,
          notes: [
            {
              daysAgo: 5,
              author: "owner",
              body: "Excisional biopsy with 2 mm margins requested; referral letter sent to plastics at the university hospital. Patient counselled on the change in border and colour since the January capture.",
            },
            {
              daysAgo: 41,
              author: "chalhoub",
              body: "Interval growth of 1.7 mm over 34 days with new peripheral globules. Recall shortened from 90 to 30 days and flagged for consultant review.",
            },
            {
              daysAgo: 168,
              author: "owner",
              body: "Border definition and colour variation both up on the previous capture. Dermoscopy repeated at higher magnification; monitoring continued at 3 months.",
            },
          ],
        },
      },
      {
        region: "CHEST",
        side: "MIDLINE",
        note: "Sternal notch, 2 cm right of midline",
        description: "Long-standing junctional naevus, unchanged by patient report.",
        archetype: "stable-benign",
        count: 3,
        start: 3.6,
        lastDaysAgo: 96,
        spanDays: 420,
        plan: { status: "MONITORING", reviewInDays: 118, intervalDays: 180 },
      },
      {
        region: "RIGHT_ARM",
        side: "RIGHT",
        note: "Extensor surface of the right forearm, mid-third",
        description: "New lesion noted by the patient in June; baseline capture only.",
        archetype: "baseline-only",
        count: 1,
        start: 4.4,
        lastDaysAgo: 34,
        spanDays: 0,
      },
    ],
  },
  {
    firstName: "Rita",
    lastName: "Khoury",
    dateOfBirth: "1978-11-02",
    mrn: "CDX-1067",
    email: "rita.khoury@gmail.com",
    phone: "+961 71 336 214",
    address: "Achrafieh, Beirut",
    notes:
      "Fitzpatrick II. Teacher. Two blistering sunburns in adolescence at Batroun. No family history of skin cancer.",
    registeredDaysAgo: 520,
    lesions: [
      {
        region: "LEFT_LEG",
        side: "LEFT",
        note: "Posterior left calf, 8 cm below the popliteal fossa",
        description:
          "Asymmetric pigmented lesion with an irregular border on the posterior calf.",
        archetype: "plateau-suspicious",
        count: 4,
        start: 5.2,
        end: 7.4,
        lastDaysAgo: 12,
        spanDays: 300,
        source: "MIXED",
        plan: {
          status: "REFERRED",
          reviewInDays: 5,
          intervalDays: 60,
          notes: [
            {
              daysAgo: 11,
              author: "chalhoub",
              body: "Referred to dermatosurgery for shave biopsy. Diameter stable over the last two captures but asymmetry remains above threshold.",
            },
            {
              daysAgo: 74,
              author: "sfeir",
              body: "Patient called to confirm the six-week recall; reports no bleeding or itching at the site.",
            },
          ],
        },
      },
      {
        region: "ABDOMEN",
        side: "MIDLINE",
        note: "Left of the umbilicus, 4 cm lateral",
        description: "Dermal naevus, stable across three annual reviews.",
        archetype: "stable-benign",
        count: 3,
        start: 4.8,
        lastDaysAgo: 74,
        spanDays: 470,
        plan: { status: "MONITORING", reviewInDays: 106, intervalDays: 180 },
      },
    ],
  },
  {
    firstName: "Joumana",
    lastName: "Sleiman",
    dateOfBirth: "1992-06-21",
    mrn: "CDX-1088",
    email: "j.sleiman@hotmail.com",
    phone: "+961 76 908 471",
    address: "Hamra, Beirut",
    notes:
      "Fitzpatrick IV. Graphic designer. Referred by her GP after a topical treatment course for an inflamed naevus.",
    registeredDaysAgo: 400,
    lesions: [
      {
        region: "RIGHT_ARM",
        side: "RIGHT",
        note: "Right deltoid, lateral aspect",
        description:
          "Inflamed compound naevus treated topically; captured before and after the treatment course.",
        archetype: "improving",
        count: 4,
        start: 7.4,
        end: 5.5,
        lastDaysAgo: 28,
        spanDays: 260,
        plan: {
          status: "MONITORING",
          reviewInDays: 92,
          intervalDays: 120,
          notes: [
            {
              daysAgo: 27,
              author: "sfeir",
              body: "Diameter and colour variation both down since the treatment course; label reverted to benign. Continue at four-month intervals.",
            },
          ],
        },
      },
      {
        region: "NECK",
        side: "MIDLINE",
        note: "Posterior hairline, midline",
        description: "Small congenital naevus, first capture at registration.",
        archetype: "baseline-only",
        count: 1,
        start: 3.1,
        lastDaysAgo: 210,
        spanDays: 0,
      },
    ],
  },
  {
    firstName: "Wissam",
    lastName: "Fakhoury",
    dateOfBirth: "1984-01-30",
    mrn: "CDX-1103",
    email: "w.fakhoury@terra.net.lb",
    phone: "+961 3 774 190",
    address: "Jounieh, Keserwan",
    notes:
      "Fitzpatrick III. Competitive open-water swimmer. Multiple atypical naevi; monitored on the device pathway with captures in Exam Room 2.",
    registeredDaysAgo: 470,
    lesions: [
      {
        region: "LOWER_BACK",
        side: "MIDLINE",
        note: "Right of midline at the level of L3",
        description:
          "Atypical naevus on the lower back, monitored via dermatoscope captures at each visit.",
        archetype: "escalating",
        count: 4,
        start: 4.6,
        end: 6.9,
        endLabel: "SUSPICIOUS",
        lastDaysAgo: 19,
        spanDays: 340,
        source: "DEVICE",
        plan: {
          status: "BIOPSY_RECOMMENDED",
          reviewInDays: -12,
          intervalDays: 45,
          notes: [
            {
              daysAgo: 18,
              author: "chalhoub",
              body: "Punch biopsy booked; recall date has passed while the patient was travelling. Reception to call and re-book this week.",
            },
          ],
        },
      },
      {
        region: "LEFT_HAND",
        side: "LEFT",
        note: "Dorsum of the left hand, second web space",
        description:
          "Poorly-defined pigmented macule; hand-held captures without a calibration reference.",
        archetype: "inconclusive",
        count: 3,
        start: 5.2,
        lastDaysAgo: 46,
        spanDays: 210,
        plan: {
          status: "MONITORING",
          reviewInDays: 44,
          intervalDays: 90,
          notes: [
            {
              daysAgo: 45,
              author: "sfeir",
              body: "Second capture was taken without the calibration ring — measurements uncalibrated. Repeat with the dermatoscope at the next visit.",
            },
          ],
        },
      },
    ],
  },
  {
    firstName: "Layal",
    lastName: "Chidiac",
    dateOfBirth: "1971-09-08",
    mrn: "CDX-1119",
    email: "l.chidiac@gmail.com",
    phone: "+961 70 221 845",
    address: "Broummana, Metn",
    notes:
      "Fitzpatrick II, >60 naevi. Sister had a melanoma excised at 46. Six-monthly full-body surveillance since 2023.",
    registeredDaysAgo: 700,
    lesions: [
      {
        region: "UPPER_BACK",
        side: "RIGHT",
        note: "Right infrascapular region, 6 cm from the midline",
        description:
          "Largest lesion in a heavily-naevoid back. Colour variation across four tones on the most recent capture.",
        archetype: "escalating",
        count: 6,
        start: 5.4,
        end: 11.2,
        endLabel: "MALIGNANT",
        lastDaysAgo: 3,
        spanDays: 560,
        source: "MIXED",
        clinicalPhotoOnLast: true,
        plan: {
          status: "REFERRED",
          reviewInDays: -1,
          intervalDays: 21,
          notes: [
            {
              daysAgo: 2,
              author: "owner",
              body: "Referred to the melanoma unit; wide local excision under discussion. Baseline-to-current diameter change is 5.8 mm over 18 months.",
            },
            {
              daysAgo: 3,
              author: "chalhoub",
              body: "Patient informed of the referral by phone and given the written handout generated from this scan.",
            },
            {
              daysAgo: 26,
              author: "sfeir",
              body: "Blue-white structures now present centrally. Three-week recall set pending the referral appointment.",
            },
          ],
        },
      },
      {
        region: "LEFT_ARM",
        side: "LEFT",
        note: "Left upper arm, posterior aspect",
        description: "Stable naevus tracked alongside the infrascapular lesion.",
        archetype: "stable-benign",
        count: 3,
        start: 4.2,
        lastDaysAgo: 62,
        spanDays: 500,
        plan: { status: "MONITORING", reviewInDays: 128, intervalDays: 180 },
      },
      {
        region: "RIGHT_LEG",
        side: "RIGHT",
        note: "Right thigh, anterolateral, 12 cm above the knee",
        description:
          "Excised in March after two suspicious captures; histology returned a benign dysplastic naevus with clear margins.",
        archetype: "post-excision",
        count: 3,
        start: 6.8,
        lastDaysAgo: 52,
        spanDays: 280,
        baselineIndex: 1,
        plan: {
          status: "RESOLVED",
          notes: [
            {
              daysAgo: 51,
              author: "sfeir",
              body: "Histology: dysplastic compound naevus, margins clear. Site closed well. Surveillance for this lesion closed; patient stays on six-monthly full-body review.",
            },
          ],
        },
      },
    ],
  },
  {
    firstName: "Elie",
    lastName: "Nassar",
    dateOfBirth: "1958-04-17",
    mrn: "CDX-1126",
    email: "e.nassar@idm.net.lb",
    phone: "+961 3 908 552",
    address: "Batroun, North Lebanon",
    notes:
      "Fitzpatrick II. Retired fisherman — 40 years of occupational sun exposure. Two actinic keratoses treated with cryotherapy in 2024.",
    registeredDaysAgo: 610,
    lesions: [
      {
        region: "HEAD",
        side: "MIDLINE",
        note: "Left temple, 2 cm anterior to the hairline",
        description:
          "Irregular pigmented lesion on chronically sun-damaged skin of the temple.",
        archetype: "escalating",
        count: 4,
        start: 5.1,
        end: 8.3,
        endLabel: "MALIGNANT",
        lastDaysAgo: 9,
        spanDays: 300,
        source: "MIXED",
        plan: {
          status: "BIOPSY_RECOMMENDED",
          reviewInDays: 2,
          intervalDays: 30,
          notes: [
            {
              daysAgo: 8,
              author: "chalhoub",
              body: "Incisional biopsy scheduled for Thursday. Site marked and photographed; patient advised to avoid aspirin beforehand.",
            },
            {
              daysAgo: 63,
              author: "owner",
              body: "Diameter 7.1 mm with an ill-defined superior margin. Escalated from routine surveillance to a four-week recall.",
            },
          ],
        },
      },
      {
        region: "RIGHT_HAND",
        side: "RIGHT",
        note: "Dorsum of the right hand, over the second metacarpal",
        description: "Solar lentigo, slowly enlarging over two years.",
        archetype: "slow-growth",
        count: 3,
        start: 4.4,
        end: 5.2,
        lastDaysAgo: 88,
        spanDays: 480,
        plan: { status: "MONITORING", reviewInDays: 92, intervalDays: 180 },
      },
      {
        region: "CHEST",
        side: "MIDLINE",
        note: "Right upper chest, below the clavicle",
        description: "Seborrhoeic keratosis, benign appearance on dermoscopy.",
        archetype: "stable-benign",
        count: 2,
        start: 5.6,
        lastDaysAgo: 88,
        spanDays: 300,
      },
    ],
  },
  {
    firstName: "Maya",
    lastName: "Rizk",
    dateOfBirth: "1996-02-11",
    mrn: "CDX-1142",
    email: "maya.rizk@gmail.com",
    phone: "+961 78 445 037",
    address: "Zalka, Metn",
    notes:
      "Fitzpatrick IV. Pharmacy student. Self-referred after a mole-mapping campaign; low overall risk.",
    registeredDaysAgo: 260,
    lesions: [
      {
        region: "RIGHT_FOOT",
        side: "RIGHT",
        note: "Dorsum of the right foot, lateral to the second toe",
        description: "Acral naevus with a regular parallel-furrow pattern.",
        archetype: "stable-benign",
        count: 2,
        start: 3.4,
        lastDaysAgo: 118,
        spanDays: 140,
      },
      {
        region: "ABDOMEN",
        side: "MIDLINE",
        note: "Right iliac fossa",
        description: "Small dermal naevus, baseline capture at registration.",
        archetype: "baseline-only",
        count: 1,
        start: 2.9,
        lastDaysAgo: 252,
        spanDays: 0,
      },
    ],
  },
  {
    firstName: "Hassan",
    lastName: "Mroueh",
    dateOfBirth: "1969-12-05",
    mrn: "CDX-1158",
    email: "h.mroueh@terra.net.lb",
    phone: "+961 3 662 173",
    address: "Tyre, South Lebanon",
    notes:
      "Fitzpatrick IV. Civil engineer. Hypertension on amlodipine. Presented after his wife noticed a change in a lesion on his back.",
    registeredDaysAgo: 330,
    lesions: [
      {
        region: "LOWER_BACK",
        side: "LEFT",
        note: "Left flank at the level of the iliac crest",
        description:
          "Pigmented lesion with an eccentric dark area on the left flank.",
        archetype: "plateau-suspicious",
        count: 3,
        start: 5.8,
        end: 7.1,
        lastDaysAgo: 21,
        spanDays: 190,
        source: "DEVICE",
        plan: {
          status: "BIOPSY_RECOMMENDED",
          reviewInDays: 9,
          intervalDays: 45,
          notes: [
            {
              daysAgo: 20,
              author: "sfeir",
              body: "Diameter and asymmetry both above threshold with an eccentric hyperpigmented area. Biopsy discussed and accepted; slot offered in two weeks.",
            },
          ],
        },
      },
      {
        region: "LEFT_LEG",
        side: "LEFT",
        note: "Left shin, anterior mid-third",
        description: "Post-inflammatory pigmentation, stable.",
        archetype: "stable-benign",
        count: 3,
        start: 4.1,
        lastDaysAgo: 105,
        spanDays: 300,
        plan: { status: "MONITORING", reviewInDays: 76, intervalDays: 180 },
      },
    ],
  },
  {
    firstName: "Lara",
    lastName: "Bou Saab",
    dateOfBirth: "1988-07-19",
    mrn: "CDX-1171",
    email: "l.bousaab@gmail.com",
    phone: "+961 71 550 928",
    address: "Dbayeh, Metn",
    notes:
      "Fitzpatrick III. Airline cabin crew. Excision of a dysplastic naevus on the neck in 2025; remains under annual review.",
    registeredDaysAgo: 560,
    lesions: [
      {
        region: "LEFT_ARM",
        side: "LEFT",
        note: "Left forearm, flexor surface near the wrist",
        description: "Slowly enlarging junctional naevus.",
        archetype: "slow-growth",
        count: 4,
        start: 3.8,
        end: 4.9,
        lastDaysAgo: 58,
        spanDays: 480,
        plan: { status: "MONITORING", reviewInDays: 152, intervalDays: 210 },
      },
      {
        region: "NECK",
        side: "MIDLINE",
        note: "Right side of the neck, over the sternocleidomastoid",
        description:
          "Excised in 2025 after two suspicious captures; histology benign with clear margins.",
        archetype: "post-excision",
        count: 3,
        start: 6.2,
        lastDaysAgo: 140,
        spanDays: 300,
        baselineIndex: 1,
        plan: {
          status: "RESOLVED",
          notes: [
            {
              daysAgo: 139,
              author: "owner",
              body: "Excision site fully healed with a fine linear scar. Histology benign, margins clear. Lesion-level surveillance closed.",
            },
          ],
        },
      },
    ],
  },
  {
    firstName: "Tony",
    lastName: "Baroudi",
    dateOfBirth: "1975-05-23",
    mrn: "CDX-1185",
    email: "t.baroudi@idm.net.lb",
    phone: "+961 3 118 764",
    address: "Baabda, Mount Lebanon",
    notes:
      "Fitzpatrick III. Restaurant owner, smoker. Irregular attender — two recalls missed in the past year.",
    registeredDaysAgo: 420,
    lesions: [
      {
        region: "CHEST",
        side: "MIDLINE",
        note: "Left pectoral region, 5 cm from the sternum",
        description: "Pigmented lesion with an irregular notched border.",
        archetype: "plateau-suspicious",
        count: 4,
        start: 5.5,
        end: 7.6,
        lastDaysAgo: 33,
        spanDays: 360,
        source: "MIXED",
        plan: {
          status: "REFERRED",
          reviewInDays: -9,
          intervalDays: 60,
          notes: [
            {
              daysAgo: 32,
              author: "chalhoub",
              body: "Referral to dermatosurgery issued. Patient has missed two recalls — reception to contact by phone rather than SMS.",
            },
          ],
        },
      },
      {
        region: "RIGHT_LEG",
        side: "RIGHT",
        note: "Right calf, posterior",
        description: "Benign dermal naevus.",
        archetype: "stable-benign",
        count: 2,
        start: 4.6,
        lastDaysAgo: 128,
        spanDays: 240,
      },
    ],
  },
  {
    firstName: "Amal",
    lastName: "Zeidan",
    dateOfBirth: "1953-10-30",
    mrn: "CDX-1194",
    email: "a.zeidan@hotmail.com",
    phone: "+961 3 245 611",
    address: "Aley, Mount Lebanon",
    notes:
      "Fitzpatrick III, type 2 diabetes. Reduced mobility — attends with her daughter. Acral lesions monitored six-monthly.",
    registeredDaysAgo: 540,
    lesions: [
      {
        region: "LEFT_FOOT",
        side: "LEFT",
        note: "Plantar surface of the left foot, under the first metatarsal head",
        description:
          "Plantar pigmented lesion; hand-held captures on a curved weight-bearing surface.",
        archetype: "inconclusive",
        count: 3,
        start: 6.1,
        lastDaysAgo: 37,
        spanDays: 240,
        plan: {
          status: "MONITORING",
          reviewInDays: 53,
          intervalDays: 90,
          notes: [
            {
              daysAgo: 36,
              author: "chalhoub",
              body: "Plantar site is hard to capture flat; the middle scan is uncalibrated. Booked for a dermatoscope capture with the ring attachment.",
            },
          ],
        },
      },
      {
        region: "UPPER_BACK",
        side: "LEFT",
        note: "Left paraspinal region, upper third",
        description: "Stable seborrhoeic keratosis.",
        archetype: "stable-benign",
        count: 3,
        start: 5.9,
        lastDaysAgo: 96,
        spanDays: 420,
        plan: { status: "MONITORING", reviewInDays: 184, intervalDays: 180 },
      },
      {
        region: "RIGHT_ARM",
        side: "RIGHT",
        note: "Right forearm, flexor aspect",
        description: "Solar lentigo, baseline capture only.",
        archetype: "baseline-only",
        count: 1,
        start: 4.2,
        lastDaysAgo: 96,
        spanDays: 0,
      },
    ],
  },
  {
    firstName: "Ziad",
    lastName: "Merhi",
    dateOfBirth: "1990-08-14",
    mrn: "CDX-1207",
    email: "z.merhi@gmail.com",
    phone: "+961 76 337 902",
    address: "Zahlé, Beqaa",
    notes:
      "Fitzpatrick IV. Vineyard manager. Captures taken on the Exam Room 1 dermatoscope during harvest-season visits.",
    registeredDaysAgo: 300,
    lesions: [
      {
        region: "RIGHT_LEG",
        side: "RIGHT",
        note: "Right thigh, lateral aspect",
        description: "Regular naevus tracked on the device pathway.",
        archetype: "stable-benign",
        count: 3,
        start: 4.3,
        lastDaysAgo: 66,
        spanDays: 250,
        source: "DEVICE",
        plan: { status: "MONITORING", reviewInDays: 114, intervalDays: 180 },
      },
    ],
  },
  {
    firstName: "Carla",
    lastName: "Yammine",
    dateOfBirth: "1982-12-27",
    mrn: "CDX-1216",
    email: "c.yammine@terra.net.lb",
    phone: "+961 70 884 512",
    address: "Byblos, Mount Lebanon",
    notes:
      "Fitzpatrick II. Yoga instructor. First pregnancy in 2025 — several naevi darkened during that period and are being re-baselined.",
    registeredDaysAgo: 380,
    lesions: [
      {
        region: "ABDOMEN",
        side: "MIDLINE",
        note: "Right upper quadrant, 6 cm below the costal margin",
        description:
          "Naevus that darkened and enlarged through pregnancy; under short-interval review.",
        archetype: "escalating",
        count: 4,
        start: 4.4,
        end: 6.6,
        endLabel: "SUSPICIOUS",
        lastDaysAgo: 24,
        spanDays: 300,
        plan: {
          status: "BIOPSY_RECOMMENDED",
          reviewInDays: 13,
          intervalDays: 45,
          notes: [
            {
              daysAgo: 23,
              author: "owner",
              body: "Change coincides with pregnancy, but the border score has kept rising post-partum. Shave biopsy offered; patient wants to discuss with her husband first.",
            },
          ],
        },
      },
      {
        region: "LEFT_HAND",
        side: "LEFT",
        note: "Left thenar eminence",
        description: "Small acral naevus, stable.",
        archetype: "stable-benign",
        count: 2,
        start: 3.2,
        lastDaysAgo: 142,
        spanDays: 200,
      },
    ],
  },
  {
    firstName: "Fouad",
    lastName: "Ghanem",
    dateOfBirth: "1947-01-09",
    mrn: "CDX-1223",
    email: "f.ghanem@idm.net.lb",
    phone: "+961 3 501 447",
    address: "Tripoli, North Lebanon",
    notes:
      "Fitzpatrick II, extensive actinic damage. Basal cell carcinoma excised from the nose in 2019. Attends every four months.",
    registeredDaysAgo: 720,
    lesions: [
      {
        region: "HEAD",
        side: "MIDLINE",
        note: "Right pre-auricular region",
        description: "Pigmented lesion on severely sun-damaged pre-auricular skin.",
        archetype: "plateau-suspicious",
        count: 3,
        start: 6.4,
        end: 7.8,
        lastDaysAgo: 16,
        spanDays: 210,
        source: "MIXED",
        plan: {
          status: "REFERRED",
          reviewInDays: -3,
          intervalDays: 30,
          notes: [
            {
              daysAgo: 15,
              author: "chalhoub",
              body: "Referred to the head-and-neck clinic given the site and his BCC history. Recall date passed while awaiting their triage.",
            },
          ],
        },
      },
      {
        region: "NECK",
        side: "MIDLINE",
        note: "Left posterior neck, below the hairline",
        description: "Inflamed keratosis treated with cryotherapy; settled since.",
        archetype: "improving",
        count: 3,
        start: 6.8,
        end: 5.4,
        lastDaysAgo: 44,
        spanDays: 200,
        plan: { status: "MONITORING", reviewInDays: 76, intervalDays: 120 },
      },
      {
        region: "LOWER_BACK",
        side: "MIDLINE",
        note: "Midline, over the sacrum",
        description: "Stable dermal naevus.",
        archetype: "stable-benign",
        count: 2,
        start: 5.1,
        lastDaysAgo: 132,
        spanDays: 260,
      },
    ],
  },
  {
    firstName: "Rana",
    lastName: "Daher",
    dateOfBirth: "1986-03-03",
    mrn: "CDX-1238",
    email: "rana.daher@gmail.com",
    phone: "+961 71 209 663",
    address: "Bhamdoun, Mount Lebanon",
    notes:
      "Fitzpatrick III. Software engineer. Family history of melanoma on the maternal side; enrolled in annual surveillance.",
    registeredDaysAgo: 350,
    lesions: [
      {
        region: "UPPER_BACK",
        side: "RIGHT",
        note: "Right shoulder blade, superior angle",
        description: "Junctional naevus with a regular reticular network.",
        archetype: "stable-benign",
        count: 3,
        start: 4.7,
        lastDaysAgo: 84,
        spanDays: 330,
        plan: { status: "MONITORING", reviewInDays: 68, intervalDays: 180 },
      },
      {
        region: "RIGHT_FOOT",
        side: "RIGHT",
        note: "Right heel, lateral border",
        description: "Acral naevus, baseline capture only.",
        archetype: "baseline-only",
        count: 1,
        start: 3.6,
        lastDaysAgo: 84,
        spanDays: 0,
      },
    ],
  },
  {
    firstName: "Michel",
    lastName: "Tannous",
    dateOfBirth: "1961-06-28",
    mrn: "CDX-1247",
    email: "m.tannous@terra.net.lb",
    phone: "+961 3 337 108",
    address: "Saida, South Lebanon",
    notes:
      "Fitzpatrick III. Taxi driver — asymmetric left-arm sun exposure through the window. Squamous cell carcinoma excised from the left forearm in 2022.",
    registeredDaysAgo: 590,
    lesions: [
      {
        region: "CHEST",
        side: "MIDLINE",
        note: "Left anterior chest, fifth intercostal space",
        description:
          "Excised in 2025 after two suspicious captures; histology benign, margins clear.",
        archetype: "post-excision",
        count: 3,
        start: 7.1,
        lastDaysAgo: 175,
        spanDays: 260,
        baselineIndex: 1,
        plan: {
          status: "RESOLVED",
          notes: [
            {
              daysAgo: 174,
              author: "sfeir",
              body: "Histology benign with clear margins; scar settled. Lesion-level surveillance closed, patient remains on annual whole-body review.",
            },
          ],
        },
      },
      {
        region: "LEFT_LEG",
        side: "LEFT",
        note: "Left thigh, medial aspect",
        description: "Benign dermal naevus.",
        archetype: "stable-benign",
        count: 2,
        start: 4.9,
        lastDaysAgo: 175,
        spanDays: 220,
      },
      {
        region: "ABDOMEN",
        side: "MIDLINE",
        note: "Left flank, 8 cm below the costal margin",
        description:
          "Newly atypical naevus picked up on the device pathway at the last visit.",
        archetype: "escalating",
        count: 3,
        start: 4.9,
        end: 6.3,
        endLabel: "SUSPICIOUS",
        lastDaysAgo: 30,
        spanDays: 220,
        source: "DEVICE",
        plan: {
          status: "MONITORING",
          reviewInDays: 7,
          intervalDays: 60,
          notes: [
            {
              daysAgo: 29,
              author: "owner",
              body: "Borderline changes on the device capture. Kept under monitoring with a six-week recall rather than an immediate biopsy; patient agrees.",
            },
          ],
        },
      },
    ],
  },
];

/* -------------------------------------------------------------------------- */
/* Deterministic helpers                                                      */
/* -------------------------------------------------------------------------- */

function hashString(value: string) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < value.length; i += 1) {
    h = Math.imul(h ^ value.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round1 = (value: number) => Math.round(value * 10) / 10;
const round2 = (value: number) => Math.round(value * 100) / 100;
const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);

/* Pin coordinates are normalized against the body-map viewBox (200 × 360). */
const REGION_PIN: Record<BodyRegion, [number, number]> = {
  HEAD: [0.46, 0.06],
  NECK: [0.5, 0.132],
  CHEST: [0.45, 0.2],
  ABDOMEN: [0.48, 0.32],
  UPPER_BACK: [0.45, 0.2],
  LOWER_BACK: [0.51, 0.32],
  LEFT_ARM: [0.725, 0.25],
  RIGHT_ARM: [0.275, 0.25],
  LEFT_HAND: [0.725, 0.375],
  RIGHT_HAND: [0.275, 0.375],
  LEFT_LEG: [0.565, 0.56],
  RIGHT_LEG: [0.435, 0.56],
  LEFT_FOOT: [0.565, 0.833],
  RIGHT_FOOT: [0.435, 0.833],
  OTHER: [0.5, 0.5],
};

function pinFor(region: BodyRegion, rand: () => number) {
  const [x, y] = REGION_PIN[region];
  const spreadX = region === "HEAD" || region.endsWith("HAND") || region.endsWith("FOOT") ? 0.02 : 0.05;
  const spreadY = region === "HEAD" || region.endsWith("HAND") || region.endsWith("FOOT") ? 0.012 : 0.035;
  return {
    x: round2(clamp(x + (rand() * 2 - 1) * spreadX, 0.02, 0.98)),
    y: round2(clamp(y + (rand() * 2 - 1) * spreadY, 0.02, 0.98)),
  };
}

/* -------------------------------------------------------------------------- */
/* Scan series generation                                                     */
/* -------------------------------------------------------------------------- */

type SeriesScan = {
  capturedAt: Date;
  label: ClassificationLabel;
  confidence: number;
  metrics: ScanMetrics;
  metricsScale: MetricsScale;
  source: ScanSource;
  /** Image appearance — falls back to the previous diameter when uncalibrated. */
  appearance: { diameterMm: number; irregularity: number; variegation: number; asymmetry: number };
};

function confidenceFor(label: ClassificationLabel, rand: () => number) {
  switch (label) {
    case "BENIGN":
      return round2(0.87 + rand() * 0.09);
    case "SUSPICIOUS":
      return round2(0.63 + rand() * 0.16);
    case "MALIGNANT":
      return round2(0.85 + rand() * 0.1);
    default:
      return round2(0.42 + rand() * 0.14);
  }
}

/*
  Capture dates: series that end in a flag tighten up as concern grows (annual →
  quarterly → monthly), stable ones stay evenly spaced.
*/
function captureDates(spec: LesionSpec) {
  const escalatingShape =
    spec.archetype === "escalating" || spec.archetype === "plateau-suspicious";
  const gaps = Array.from({ length: Math.max(0, spec.count - 1) }, (_, i) =>
    escalatingShape ? Math.pow(0.72, i) : 1,
  );
  const total = gaps.reduce((sum, gap) => sum + gap, 0) || 1;
  const dates: number[] = [spec.lastDaysAgo];
  // Walk backwards from the newest capture.
  for (let i = 0; i < gaps.length; i += 1) {
    const span = (gaps[i]! / total) * spec.spanDays;
    dates.push(dates[dates.length - 1]! + span);
  }
  return dates.reverse().map((value) => daysAgo(Math.round(value)));
}

function areaFor(diameter: number, irregularity: number) {
  return round1(Math.PI * (diameter / 2) ** 2 * (0.92 - irregularity * 0.14));
}

function buildSeries(spec: LesionSpec, key: string): SeriesScan[] {
  const rand = mulberry32(hashString(`${key}|series`));
  const dates = captureDates(spec);
  const jitter = (amount: number) => (rand() * 2 - 1) * amount;
  const span = (from: number, to: number, t: number) => from + (to - from) * t;

  // Clinics run both pathways: some visits are captured on the dermatoscope,
  // others measured by hand. Alternate so neither dominates the recent-scan list.
  const sourceFor = (index: number): ScanSource => {
    if (spec.source === "DEVICE") return "DEVICE";
    if (spec.source === "MIXED") return index % 2 === 1 ? "DEVICE" : "MANUAL";
    return "MANUAL";
  };

  const out: SeriesScan[] = [];
  for (let i = 0; i < spec.count; i += 1) {
    const t = spec.count === 1 ? 0 : i / (spec.count - 1);
    const source = sourceFor(i);
    let label: ClassificationLabel = "BENIGN";
    let diameter: number | null = spec.start;
    let asymmetry = 2;
    let border = 2;
    let color = 2;
    let scale: MetricsScale = source === "DEVICE" ? "DERMOSCOPE" : "CLINICIAN_MEASURED";

    switch (spec.archetype) {
      case "stable-benign":
      case "baseline-only": {
        diameter = round1(spec.start + jitter(0.12));
        asymmetry = round1(1.3 + rand() * 1.4);
        border = round1(1.5 + rand() * 1.5);
        color = round1(1.2 + rand() * 1.5);
        break;
      }
      case "slow-growth": {
        diameter = round1(span(spec.start, spec.end ?? spec.start + 0.6, t) + jitter(0.08));
        asymmetry = round1(span(1.8, 3.1, t) + jitter(0.2));
        border = round1(span(2.1, 3.4, t) + jitter(0.2));
        color = round1(span(1.9, 3.2, t) + jitter(0.2));
        break;
      }
      case "escalating": {
        // Growth accelerates, so the recent intervals carry the change.
        const ease = Math.pow(t, 1.7);
        diameter = round1(span(spec.start, spec.end ?? spec.start + 4, ease) + jitter(0.1));
        asymmetry = round1(span(2.2, 7.4, ease) + jitter(0.25));
        border = round1(span(2.5, 8.1, ease) + jitter(0.25));
        color = round1(span(2, 8.5, ease) + jitter(0.25));
        label =
          t < 0.35
            ? "BENIGN"
            : i === spec.count - 1
              ? (spec.endLabel ?? "SUSPICIOUS")
              : "SUSPICIOUS";
        break;
      }
      case "plateau-suspicious": {
        // Grows, then holds — the label stays flagged while size settles.
        const ease = Math.min(1, t * 1.6);
        diameter = round1(span(spec.start, spec.end ?? spec.start + 2, ease) + jitter(0.1));
        asymmetry = round1(span(2.6, 6.4, ease) + jitter(0.25));
        border = round1(span(2.8, 6.8, ease) + jitter(0.25));
        color = round1(span(2.4, 5.9, ease) + jitter(0.25));
        label = t < 0.3 ? "BENIGN" : "SUSPICIOUS";
        break;
      }
      case "improving": {
        diameter = round1(span(spec.start, spec.end ?? spec.start - 1.5, t) + jitter(0.08));
        asymmetry = round1(span(5.6, 2.6, t) + jitter(0.2));
        border = round1(span(5.9, 2.9, t) + jitter(0.2));
        color = round1(span(6.2, 2.4, t) + jitter(0.2));
        label = t < 0.5 ? "SUSPICIOUS" : "BENIGN";
        break;
      }
      case "post-excision": {
        // Suspicious, excised, then a small quiet scar.
        if (i === 0) {
          diameter = round1(spec.start);
          asymmetry = round1(5.8 + jitter(0.3));
          border = round1(6.2 + jitter(0.3));
          color = round1(5.4 + jitter(0.3));
          label = "SUSPICIOUS";
        } else {
          diameter = round1((i === 1 ? 2.3 : 1.9) + jitter(0.08));
          asymmetry = round1(1.6 + jitter(0.25));
          border = round1(1.8 + jitter(0.25));
          color = round1(1.3 + jitter(0.2));
          label = "BENIGN";
        }
        break;
      }
      case "inconclusive": {
        label = "INCONCLUSIVE";
        asymmetry = round1(3.4 + rand() * 1.6);
        border = round1(3.8 + rand() * 1.6);
        color = round1(3.1 + rand() * 1.5);
        if (i === 1) {
          // Captured without a calibration reference: no usable diameter.
          diameter = null;
          scale = "UNCALIBRATED";
        } else {
          diameter = round1(span(spec.start, spec.start + 0.5, t) + jitter(0.12));
        }
        break;
      }
    }

    asymmetry = round1(clamp(asymmetry, 0.4, 9.6));
    border = round1(clamp(border, 0.4, 9.6));
    color = round1(clamp(color, 0.4, 9.6));

    const metrics: ScanMetrics = {
      asymmetry_score: asymmetry,
      border_irregularity_score: border,
      color_variation_score: color,
      ...(diameter === null
        ? {}
        : { diameter_mm: diameter, area_mm2: areaFor(diameter, border / 10) }),
    };

    const appearanceDiameter =
      diameter ?? out.at(-1)?.appearance.diameterMm ?? spec.start;

    out.push({
      capturedAt: dates[i]!,
      label,
      confidence: confidenceFor(label, rand),
      metrics,
      metricsScale: scale,
      source,
      appearance: {
        diameterMm: appearanceDiameter,
        irregularity: border / 10,
        variegation: color / 10,
        asymmetry: asymmetry / 10,
      },
    });
  }

  return out;
}

/* -------------------------------------------------------------------------- */
/* AI narratives                                                              */
/* -------------------------------------------------------------------------- */

const DISCLAIMER =
  "This narrative is decision support only and is not a diagnosis. The recorded label and confidence come from the capture device, not from this summary.";

const MODEL_BY_KIND: Record<InsightKind, string> = {
  // Must match modelByKind in src/server/ai/insights.ts, or the cache misses.
  PATIENT_EXPLANATION: "claude-haiku-4-5",
  CLINICAL_SUMMARY: "claude-opus-4-8",
  EVOLUTION_NARRATIVE: "claude-opus-4-8",
};

function metricValue(scan: SeriesScan, key: keyof ScanMetrics) {
  const value = scan.metrics[key];
  return typeof value === "number" ? value : null;
}

function signed(value: number, digits = 1) {
  return `${value > 0 ? "+" : ""}${value.toFixed(digits)}`;
}

function evolutionNarrative(site: string, series: SeriesScan[], trendWord: string) {
  const first = series[0]!;
  const last = series.at(-1)!;
  const days = Math.round(
    (last.capturedAt.getTime() - first.capturedAt.getTime()) / 86_400_000,
  );
  const months = Math.max(1, Math.round(days / 30.4));
  const d0 = metricValue(first, "diameter_mm");
  const d1 = metricValue(last, "diameter_mm");
  const diameterDelta = d0 !== null && d1 !== null ? round1(d1 - d0) : null;
  const labels = [...new Set(series.map((scan) => scan.label))].join(" → ");
  const deviceCount = series.filter((scan) => scan.source === "DEVICE").length;
  const uncalibrated = series.filter((scan) => scan.metricsScale === "UNCALIBRATED").length;

  // Largest single-interval diameter jump, for the narrative.
  let biggestJump = { delta: 0, index: 0 };
  for (let i = 1; i < series.length; i += 1) {
    const prev = metricValue(series[i - 1]!, "diameter_mm");
    const cur = metricValue(series[i]!, "diameter_mm");
    if (prev === null || cur === null) continue;
    if (cur - prev > biggestJump.delta) biggestJump = { delta: round1(cur - prev), index: i };
  }

  const metricTrends = (
    [
      ["diameter_mm", "Diameter", "mm"],
      ["asymmetry_score", "Asymmetry", "/10"],
      ["border_irregularity_score", "Border irregularity", "/10"],
      ["color_variation_score", "Colour variation", "/10"],
    ] as const
  ).flatMap(([key, label, unit]) => {
    const from = metricValue(first, key);
    const to = metricValue(last, key);
    if (from === null || to === null) return [];
    const delta = round1(to - from);
    return [
      {
        metric: key,
        direction: delta > 0.2 ? "increasing" : delta < -0.2 ? "decreasing" : "stable",
        note: `${label} ${from}${unit} → ${to}${unit} (${signed(delta)}) across ${series.length} captures.`,
      },
    ];
  });

  const sentences: string[] = [];
  if (diameterDelta !== null) {
    sentences.push(
      `Recorded diameter moved ${d0} mm → ${d1} mm (${signed(diameterDelta)} mm) over ${days} days at the ${site.toLowerCase()}.`,
    );
  } else {
    sentences.push(
      `The series covers ${days} days at the ${site.toLowerCase()}, with at least one capture that carries no usable diameter.`,
    );
  }
  if (biggestJump.delta > 0.3) {
    sentences.push(
      `The largest single-interval change was ${signed(biggestJump.delta)} mm between captures ${biggestJump.index} and ${biggestJump.index + 1}.`,
    );
  }
  sentences.push(
    `Asymmetry, border and colour scores read ${metricValue(last, "asymmetry_score")}, ${metricValue(last, "border_irregularity_score")} and ${metricValue(last, "color_variation_score")} out of 10 on the most recent capture.`,
  );
  sentences.push(`Recorded labels across the series ran ${labels}.`);
  if (uncalibrated > 0) {
    sentences.push(
      `${uncalibrated} of ${series.length} captures were uncalibrated, so absolute measurements are not directly comparable — weight the change in shape and colour over the millimetre figures.`,
    );
  } else if (deviceCount > 0) {
    sentences.push(
      `${deviceCount} of ${series.length} captures came from the dermatoscope at a calibrated scale, so the interval measurements are comparable.`,
    );
  }

  return {
    overview: `${series.length} captures over ${months} month${months === 1 ? "" : "s"} · ${trendWord.toLowerCase()} on the recorded metrics`,
    metricTrends,
    classificationTrend: `Stored labels moved ${labels}. This narrative describes the recorded labels only and does not create a new risk assessment.`,
    narrative: sentences.join(" "),
    disclaimer: DISCLAIMER,
  };
}

function clinicalSummary(
  site: string,
  series: SeriesScan[],
  ageBandYears: number,
  statusWord: string,
) {
  const last = series.at(-1)!;
  const previous = series.at(-2) ?? null;
  const diameter = metricValue(last, "diameter_mm");
  const asymmetry = metricValue(last, "asymmetry_score") ?? 0;
  const border = metricValue(last, "border_irregularity_score") ?? 0;
  const color = metricValue(last, "color_variation_score") ?? 0;
  const prevDiameter = previous ? metricValue(previous, "diameter_mm") : null;
  const intervalDays = previous
    ? Math.round((last.capturedAt.getTime() - previous.capturedAt.getTime()) / 86_400_000)
    : null;

  const notableFindings: string[] = [];
  if (diameter !== null) {
    notableFindings.push(
      diameter >= 6
        ? `Diameter ${diameter} mm is above the 6 mm ABCDE threshold.`
        : `Diameter ${diameter} mm remains below the 6 mm ABCDE threshold.`,
    );
  } else {
    notableFindings.push(
      "No usable diameter on this capture — the metrics scale is recorded as uncalibrated.",
    );
  }
  if (prevDiameter !== null && diameter !== null && intervalDays !== null) {
    notableFindings.push(
      `Interval change ${signed(round1(diameter - prevDiameter))} mm over ${intervalDays} days since the previous capture.`,
    );
  }
  if (border >= 5) notableFindings.push(`Border irregularity ${border}/10 with an ill-defined margin.`);
  if (color >= 5) notableFindings.push(`Colour variation ${color}/10, spanning three or more tones.`);
  if (last.source === "DEVICE") {
    notableFindings.push("Captured by a registered dermatoscope at a calibrated scale.");
  }

  const abcdeFlags = [
    asymmetry >= 5 ? `A — asymmetry ${asymmetry}/10` : null,
    border >= 5 ? `B — border ${border}/10` : null,
    color >= 5 ? `C — colour ${color}/10` : null,
    diameter !== null && diameter >= 6 ? `D — diameter ${diameter} mm` : null,
    series.length > 1 ? `E — ${series.length} captures available for interval comparison` : "E — no prior capture to compare against",
  ].filter((value): value is string => value !== null);

  const considerations = [
    `Management is currently recorded as ${statusWord.toLowerCase()}; any escalation is a clinician decision.`,
    diameter !== null
      ? "Compare against the anchored baseline before changing the recall interval."
      : "Repeat with the calibration reference in place before drawing conclusions from absolute values.",
    `Patient is in the ${ageBandYears}s age band; weigh the recorded metrics against site, phototype and history.`,
  ];

  return {
    summary: `Recorded ${last.label} at ${Math.round(last.confidence * 100)}% confidence for the ${site.toLowerCase()}${
      diameter !== null ? `, diameter ${diameter} mm` : ""
    }${
      prevDiameter !== null && diameter !== null
        ? ` (${signed(round1(diameter - prevDiameter))} mm on the previous capture)`
        : ""
    }.`,
    notableFindings,
    abcdeFlags,
    confidenceInterpretation: `The ${Math.round(last.confidence * 100)}% figure is the device's confidence in the recorded ${last.label} label — it is not a probability of malignancy.`,
    considerations,
    disclaimer: DISCLAIMER,
  };
}

function patientExplanation(site: string, series: SeriesScan[], statusWord: string) {
  const last = series.at(-1)!;
  const diameter = metricValue(last, "diameter_mm");
  const flagged = last.label === "SUSPICIOUS" || last.label === "MALIGNANT";
  const nextStepByStatus: Record<string, string> = {
    BIOPSY_RECOMMENDED:
      "Your doctor has recommended taking a small sample of the spot (a biopsy) so the laboratory can look at it directly. The clinic will contact you with an appointment.",
    REFERRED:
      "You have been referred to a specialist team. They will review these images and contact you about the next appointment.",
    MONITORING:
      "Your doctor will keep photographing this spot at your review appointments so any change is caught early. Please keep the appointment you have been given.",
    RESOLVED:
      "This spot has been dealt with and no further checks are planned for it. Keep coming to your general skin reviews.",
  };

  return {
    headline: flagged
      ? `The spot on your ${site.toLowerCase()} has changed and needs a closer look`
      : `The spot on your ${site.toLowerCase()} looks stable`,
    whatThisMeans: flagged
      ? `The camera recorded this spot as "${last.label.toLowerCase()}", which means it has features your doctor wants to examine further${
          diameter !== null ? `, and it now measures about ${diameter} mm across` : ""
        }. That is not the same as a diagnosis — it is a reason to look properly.`
      : `The camera recorded this spot as "${last.label.toLowerCase()}"${
          diameter !== null ? ` at about ${diameter} mm across` : ""
        }. Nothing about this capture calls for urgent action, and your doctor will keep an eye on it over time.`,
    aboutConfidence: `The ${Math.round(last.confidence * 100)}% score you may see next to this scan is how sure the camera is about the label it recorded. It is not a percentage chance of cancer.`,
    nextSteps: nextStepByStatus[statusWord] ?? nextStepByStatus.MONITORING!,
    disclaimer:
      "This explanation is written to help you understand what was recorded. It is not a diagnosis — your doctor decides what happens next.",
  };
}

/* -------------------------------------------------------------------------- */
/* Storage                                                                    */
/* -------------------------------------------------------------------------- */

/*
  Seeding a hosted deployment often means no reachable object storage (the
  credentials there are write-only, or the bucket lives behind a private
  network). Pass --skip-images (or SEED_SKIP_IMAGE_UPLOAD=1) and the seed still
  renders every image to record its true content hash, but writes no objects:
  the image proxy re-renders byte-identical bytes from the object key, so the
  dashboard looks exactly the same.
*/
const skipImageUpload =
  process.argv.includes("--skip-images") || process.env.SEED_SKIP_IMAGE_UPLOAD === "1";

const storage = new S3Client({
  region: env.S3_REGION,
  endpoint: env.S3_ENDPOINT,
  forcePathStyle: true,
  credentials: {
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  },
});

async function ensureBucket() {
  if (skipImageUpload) return;
  try {
    await storage.send(new CreateBucketCommand({ Bucket: env.S3_BUCKET }));
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (!["BucketAlreadyExists", "BucketAlreadyOwnedByYou"].includes(name)) throw error;
  }
}

type ImageJob = {
  objectKey: string;
  seed: string;
  label: RiskLabel;
  view: "DERMOSCOPIC" | "CLINICAL";
  appearance: SeriesScan["appearance"];
};

async function renderAndUpload(job: ImageJob) {
  const { data, width, height } = await renderDermoscopyImage({
    seed: job.seed,
    label: job.label,
    diameterMm: job.appearance.diameterMm,
    irregularity: job.appearance.irregularity,
    variegation: job.appearance.variegation,
    asymmetry: job.appearance.asymmetry,
    view: job.view,
  });
  if (!skipImageUpload) {
    await storage.send(
      new PutObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: job.objectKey,
        Body: data,
        ContentType: "image/webp",
      }),
    );
  }
  return {
    contentHash: createHash("sha256").update(data).digest("hex"),
    width,
    height,
  };
}

/* -------------------------------------------------------------------------- */
/* Seed                                                                       */
/* -------------------------------------------------------------------------- */

async function resetClinicalData(keepClerkUserIds: string[]) {
  await sql`
    truncate table
      audit_log,
      ai_insight,
      management_note,
      management_plan,
      scan_image,
      classification,
      scan,
      ingestion_event,
      lesion,
      patient,
      device
    cascade
  `;

  // Drop workspaces and identities left behind by tests or older seeds.
  const org = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.clerkOrgId, CLINIC.clerkOrgId));
  const keptOrgId = org[0]?.id;

  const keptUsers = await db
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.clerkUserId, keepClerkUserIds));
  const keptUserIds = keptUsers.map((row) => row.id);

  if (keptOrgId && keptUserIds.length > 0) {
    await db
      .delete(memberships)
      .where(
        and(
          eq(memberships.orgId, keptOrgId),
          notInArray(memberships.userId, keptUserIds),
        ),
      );
  }
  if (keptOrgId) {
    await db.delete(memberships).where(notInArray(memberships.orgId, [keptOrgId]));
    await db.delete(organizations).where(notInArray(organizations.id, [keptOrgId]));
  }
  if (keptUserIds.length > 0) {
    await db.delete(users).where(notInArray(users.id, keptUserIds));
  }
}

async function main() {
  const startedAt = Date.now();
  console.log("→ resetting clinical data");
  await resetClinicalData(STAFF.map((member) => member.clerkUserId));
  await ensureBucket();

  /* ---- organization + staff ---- */
  const org = await upsertOrganization(CLINIC);
  const contexts = new Map<StaffKey, OrgContext>();
  for (const member of STAFF) {
    const user = await upsertUser({
      clerkUserId: member.clerkUserId,
      email: member.email,
      displayName: member.displayName,
    });
    const membership = await upsertMembership({
      orgId: org.id,
      userId: user.id,
      role: member.role,
      status: "ACTIVE",
    });
    await db
      .update(memberships)
      .set({ createdAt: daysAgo(member.joinedDaysAgo) })
      .where(eq(memberships.id, membership.id));
    contexts.set(member.key, {
      userId: user.id,
      orgId: org.id,
      role: member.role,
      membershipId: membership.id,
      actorType: "USER",
      displayName: user.displayName,
    });
  }
  const owner = contexts.get("owner")!;
  const scoped = repo(owner);
  console.log(`→ ${CLINIC.name} · ${STAFF.length} members`);

  /* ---- devices ---- */
  const deviceIds: string[] = [];
  for (const spec of DEVICES) {
    const created = await deviceService.create(owner, {
      name: spec.name,
      serial: spec.serial,
    });
    await db
      .update(devices)
      .set({ createdAt: daysAgo(spec.registeredDaysAgo) })
      .where(eq(devices.id, created.device.id));
    if (spec.revoked) {
      await deviceService.revoke(owner, created.device.id);
    } else {
      deviceIds.push(created.device.id);
      console.log(`→ device ${spec.serial} key: ${created.rawKey}`);
    }
  }

  /* ---- patients, lesions, scans, images ---- */
  let scanCount = 0;
  let imageCount = 0;
  const seededLesions: Array<{
    lesionId: string;
    patientId: string;
    site: string;
    series: SeriesScan[];
    spec: LesionSpec;
    ageYears: number;
    statusWord: string;
    lastScanId: string;
  }> = [];

  for (const patientSpec of PATIENTS) {
    const patient = await patientService.create(owner, {
      firstName: patientSpec.firstName,
      lastName: patientSpec.lastName,
      dateOfBirth: patientSpec.dateOfBirth,
      mrn: patientSpec.mrn,
      email: patientSpec.email,
      phone: patientSpec.phone,
      address: patientSpec.address,
      notes: patientSpec.notes,
    });
    await db
      .update(patientTable)
      .set({ createdAt: daysAgo(patientSpec.registeredDaysAgo) })
      .where(eq(patientTable.id, patient.id));

    const ageYears = Math.floor(
      (Date.now() - new Date(patientSpec.dateOfBirth).getTime()) / 31_557_600_000,
    );

    for (const [lesionIndex, lesionSpec] of patientSpec.lesions.entries()) {
      const key = `${patientSpec.mrn}|${lesionIndex}`;
      const rand = mulberry32(hashString(`${key}|pin`));
      const pin = pinFor(lesionSpec.region, rand);
      const lesion = await lesionService.create(owner, {
        patientId: patient.id,
        bodyRegion: lesionSpec.region,
        bodySide: lesionSpec.side,
        bodyLocationNote: lesionSpec.note,
        bodyMapX: pin.x,
        bodyMapY: pin.y,
        description: lesionSpec.description,
      });

      const series = buildSeries(lesionSpec, key);
      await db
        .update(lesionTable)
        .set({ createdAt: new Date(series[0]!.capturedAt.getTime() - 86_400_000) })
        .where(eq(lesionTable.id, lesion.id));

      const scanIds: string[] = [];
      for (const [scanIndex, scan] of series.entries()) {
        const basePath = `org_${org.id}/patient_${patient.id}/lesion_${lesion.id}`;
        const views: Array<"DERMOSCOPIC" | "CLINICAL"> =
          lesionSpec.clinicalPhotoOnLast && scanIndex === series.length - 1
            ? ["DERMOSCOPIC", "CLINICAL"]
            : ["DERMOSCOPIC"];

        const images = [];
        for (const view of views) {
          const fileName = `${encodeDermoscopyHint({
            index: scanIndex + 1,
            label: scan.label as RiskLabel,
            diameterMm: scan.appearance.diameterMm,
            irregularity: scan.appearance.irregularity,
            variegation: scan.appearance.variegation,
            asymmetry: scan.appearance.asymmetry,
            view,
          })}.webp`;
          const objectKey = `${basePath}/scan_${scanIndex + 1}/${fileName}`;
          const uploaded = await renderAndUpload({
            objectKey,
            seed: `lesion_${lesion.id}`,
            label: scan.label as RiskLabel,
            view,
            appearance: scan.appearance,
          });
          images.push({
            objectKey,
            imageType: view,
            isPrimary: view === "DERMOSCOPIC",
            contentHash: uploaded.contentHash,
            width: uploaded.width,
            height: uploaded.height,
          });
          imageCount += 1;
        }

        // Attribute captures to whoever plausibly took them.
        const recorder =
          scan.source === "DEVICE"
            ? contexts.get(scanIndex % 2 === 0 ? "nurse" : "nurse2")!
            : contexts.get(scanIndex % 3 === 0 ? "owner" : scanIndex % 3 === 1 ? "chalhoub" : "sfeir")!;

        const created = await createFinalizedScan(
          {
            lesionId: lesion.id,
            capturedAt: scan.capturedAt,
            source: scan.source,
            deviceId:
              scan.source === "DEVICE"
                ? deviceIds[scanIndex % deviceIds.length]
                : undefined,
            classification: {
              label: scan.label,
              confidence: scan.confidence,
              confidenceLabel: scan.label,
              metrics: scan.metrics,
              metricsScale: scan.metricsScale,
            },
            images,
          },
          recorder,
        );
        scanIds.push(created.scan.id);
        await db
          .update(scanTable)
          .set({ createdAt: scan.capturedAt })
          .where(eq(scanTable.id, created.scan.id));
        scanCount += 1;
      }

      // Post-excision series are re-anchored to the first post-operative capture.
      if (lesionSpec.baselineIndex !== undefined && scanIds[lesionSpec.baselineIndex]) {
        await lesionService.setBaseline(owner, lesion.id, scanIds[lesionSpec.baselineIndex]!);
      }

      /* ---- management plan, recall, notes ---- */
      const plan = lesionSpec.plan;
      const statusWord = plan?.status ?? "MONITORING";
      if (plan) {
        const author = contexts.get("owner")!;
        await managementService.setStatus(author, {
          lesionId: lesion.id,
          status: plan.status,
        });
        if (plan.reviewInDays !== undefined) {
          await managementService.setRecall(author, {
            lesionId: lesion.id,
            nextReviewAt: inDays(plan.reviewInDays),
            recallIntervalDays: plan.intervalDays ?? null,
          });
        }
        for (const note of plan.notes ?? []) {
          const created = await managementService.addNote(contexts.get(note.author)!, {
            lesionId: lesion.id,
            body: note.body,
          });
          await db
            .update(managementNotes)
            .set({ createdAt: daysAgo(note.daysAgo) })
            .where(eq(managementNotes.id, created.id));
        }
        await db
          .update(managementPlans)
          .set({ updatedAt: daysAgo(plan.notes?.[0]?.daysAgo ?? lesionSpec.lastDaysAgo) })
          .where(eq(managementPlans.lesionId, lesion.id));
      }

      seededLesions.push({
        lesionId: lesion.id,
        patientId: patient.id,
        site: formatLesionSite(lesionSpec.side, lesionSpec.region),
        series,
        spec: lesionSpec,
        ageYears,
        statusWord,
        lastScanId: scanIds.at(-1)!,
      });
    }
    console.log(
      `→ ${patientSpec.firstName} ${patientSpec.lastName} (${patientSpec.mrn}) · ${patientSpec.lesions.length} lesions`,
    );
  }

  /* ---- AI insights, keyed to the payload the app would send ---- */
  let insightCount = 0;
  async function seedInsight(input: {
    subjectType: "SCAN" | "LESION";
    subjectId: string;
    kind: InsightKind;
    content: unknown;
    createdAt: Date;
    author: OrgContext;
  }) {
    const deidentified = await buildDeidentifiedPayload(input.author, {
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      kind: input.kind,
    });
    const insight = await repo(input.author).insights.insert({
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      patientId: deidentified.patientId,
      kind: input.kind,
      model: MODEL_BY_KIND[input.kind],
      promptVersion: PROMPT_VERSION,
      inputHash: inputHash(deidentified.payload),
      content: input.content,
      status: "COMPLETED",
    });
    await db
      .update(aiInsights)
      .set({ createdAt: input.createdAt, updatedAt: input.createdAt })
      .where(eq(aiInsights.id, insight.id));
    insightCount += 1;
  }

  for (const entry of seededLesions) {
    const timeline = await lesionService.timeline(owner, entry.lesionId);
    const flagged = entry.series.at(-1)!.label === "SUSPICIOUS" || entry.series.at(-1)!.label === "MALIGNANT";
    const author = contexts.get(flagged ? "owner" : "chalhoub")!;
    const generatedAt = daysAgo(Math.max(0, entry.spec.lastDaysAgo - 1));

    if (entry.series.length >= 3 || (flagged && entry.series.length >= 2)) {
      await seedInsight({
        subjectType: "LESION",
        subjectId: entry.lesionId,
        kind: "EVOLUTION_NARRATIVE",
        content: evolutionNarrative(entry.site, entry.series, timeline.trend),
        createdAt: generatedAt,
        author,
      });
    }

    // Clinician summary + patient handout on the newest capture of anything
    // flagged, plus a couple of benign series so the pattern is not "red only".
    const wantsScanInsights = flagged || entry.spec.archetype === "post-excision";
    if (wantsScanInsights) {
      await seedInsight({
        subjectType: "SCAN",
        subjectId: entry.lastScanId,
        kind: "CLINICAL_SUMMARY",
        content: clinicalSummary(entry.site, entry.series, Math.floor(entry.ageYears / 10) * 10, entry.statusWord),
        createdAt: generatedAt,
        author,
      });
      await seedInsight({
        subjectType: "SCAN",
        subjectId: entry.lastScanId,
        kind: "PATIENT_EXPLANATION",
        content: patientExplanation(entry.site, entry.series, entry.statusWord),
        createdAt: generatedAt,
        author,
      });
    }
  }

  /* ---- ingestion log for the device pathway ---- */
  const deviceScans = await db
    .select({ id: scanTable.id, deviceId: scanTable.deviceId, capturedAt: scanTable.capturedAt })
    .from(scanTable)
    .where(and(eq(scanTable.orgId, org.id), eq(scanTable.source, "DEVICE")))
    .limit(14);

  for (const scan of deviceScans) {
    if (!scan.deviceId) continue;
    const event = await scoped.ingestion.createEvent({
      deviceId: scan.deviceId,
      idempotencyKey: `seed-${scan.id}`,
      rawPayload: {
        capturedAt: scan.capturedAt.toISOString(),
        subject: { lesionId: "…" },
        firmware: "lumiscan-esp32/1.4.2",
        transport: "wifi",
      },
    });
    await scoped.ingestion.updateEvent({
      id: event.id,
      status: "AUTO_MATCHED",
      resolvedScanId: scan.id,
      responsePayload: { scanId: scan.id, status: "AUTO_MATCHED" },
    });
  }

  // One capture the device could not match, and one that failed validation —
  // the states the reconciliation queue exists for.
  if (deviceIds[0]) {
    const unmatched = await scoped.ingestion.createEvent({
      deviceId: deviceIds[0],
      idempotencyKey: "seed-unmatched-mrn",
      rawPayload: {
        capturedAt: daysAgo(2).toISOString(),
        patientRef: { mrn: "CDX-1399", bodyRegionHint: "UPPER_BACK" },
        firmware: "lumiscan-esp32/1.4.2",
      },
    });
    await scoped.ingestion.updateEvent({
      id: unmatched.id,
      status: "NEEDS_RECONCILIATION",
      responsePayload: { error: "No patient matches MRN CDX-1399 in this organization." },
    });
    const failed = await scoped.ingestion.createEvent({
      deviceId: deviceIds[0],
      idempotencyKey: "seed-failed-payload",
      rawPayload: {
        capturedAt: daysAgo(5).toISOString(),
        classification: { label: "UNKNOWN" },
      },
    });
    await scoped.ingestion.updateEvent({
      id: failed.id,
      status: "FAILED",
      responsePayload: { error: "classification.label: invalid enum value" },
    });
  }

  const [patientTotal, lesionTotal] = await Promise.all([
    scoped.patients.list(),
    scoped.lesions.list(),
  ]);
  const flaggedTotal = lesionTotal.filter(
    (lesion) => lesion.currentRisk === "SUSPICIOUS" || lesion.currentRisk === "MALIGNANT",
  ).length;

  console.log(
    [
      "",
      `Seed complete in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
      `  clinic     ${CLINIC.name}`,
      `  members    ${STAFF.length}`,
      `  patients   ${patientTotal.length}`,
      `  lesions    ${lesionTotal.length} (${flaggedTotal} flagged)`,
      `  scans      ${scanCount}`,
      `  images     ${imageCount}${skipImageUpload ? " (rendered, not uploaded — proxy re-renders them)" : ""}`,
      `  insights   ${insightCount}`,
      "",
    ].join("\n"),
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    storage.destroy();
    await sql.end({ timeout: 5 });
  });
