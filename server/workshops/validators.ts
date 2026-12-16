/**
 * TD-WMS Phase 1 — Input Validation, Identity Normalization & Dynamic Form Validator
 *
 * Enforces:
 * - Strict Zod schemas for queries, forms, and registrations
 * - Email normalization (trim + lowercase)
 * - Phone E.164 normalization via libphonenumber-js (default region IN)
 * - High-entropy Idempotency-Key validation & canonical SHA-256 request fingerprinting
 * - Declarative validation for all 7 custom question types (zero executable code, zero unsafe HTML)
 */

import crypto from 'crypto';
import { z } from 'zod';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { WorkshopDomainError } from './errors';

export const CUSTOM_FIELD_TYPES = [
  'short_text',
  'long_text',
  'dropdown',
  'radio',
  'checkbox_multi',
  'number',
  'yes_no',
] as const;

export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number];

export const PARTICIPANT_CATEGORIES = [
  'student',
  'fresher',
  'working_professional',
] as const;

export type ParticipantCategory = (typeof PARTICIPANT_CATEGORIES)[number];

const UNSAFE_HTML_RE = /<\s*\/?\s*[a-zA-Z][^>]*>/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;

export function assertNoUnsafeHtml(value: string, fieldName: string): void {
  if (UNSAFE_HTML_RE.test(value)) {
    throw new WorkshopDomainError(
      400,
      'UNSAFE_HTML_DISALLOWED',
      `Field '${fieldName}' must contain plain text only.`
    );
  }
}

export function normalizeEmail(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  const parsed = z.string().email().max(255).safeParse(normalized);
  if (!parsed.success) {
    throw new WorkshopDomainError(422, 'INVALID_EMAIL', 'Please enter a valid email address.', {
      email: 'Invalid email address.',
    });
  }
  return normalized;
}

export function normalizePhoneE164(raw: string): string {
  const cleaned = raw.trim();
  const phone = parsePhoneNumberFromString(cleaned, 'IN');
  if (!phone || !phone.isValid()) {
    throw new WorkshopDomainError(
      422,
      'INVALID_PHONE',
      'Please enter a valid mobile number (10-digit Indian or international format).',
      { phone: 'Invalid mobile number.' }
    );
  }
  return phone.number; // Strict E.164 e.g. +919876543210
}

export function validateIdempotencyKey(rawHeader: string | undefined): string {
  if (!rawHeader || typeof rawHeader !== 'string') {
    throw new WorkshopDomainError(
      400,
      'MISSING_IDEMPOTENCY_KEY',
      'A high-entropy Idempotency-Key header (16-128 URL-safe characters) is required.'
    );
  }
  const key = rawHeader.trim();
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    throw new WorkshopDomainError(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key must be 16-128 characters using letters, numbers, hyphens, or underscores.'
    );
  }
  // Reject trivial low-entropy keys such as repeated single characters ("aaaaaaaaaaaaaaaa")
  const uniqueChars = new Set(key).size;
  if (uniqueChars < 4) {
    throw new WorkshopDomainError(
      400,
      'LOW_ENTROPY_IDEMPOTENCY_KEY',
      'Idempotency-Key must be a high-entropy random identifier (e.g. UUIDv4).'
    );
  }
  return key;
}

export const publicWorkshopListQuerySchema = z.object({
  status: z.enum(['all', 'upcoming', 'ongoing', 'completed']).optional().default('all'),
  category: z.string().trim().max(100).optional(),
  mode: z.enum(['online', 'offline', 'hybrid']).optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).max(1000).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(12),
});

export const slugParamSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Invalid workshop slug format.')
  .max(160);

export const declarativeValidationRulesSchema = z
  .object({
    minLength: z.number().int().min(0).max(5000).optional(),
    maxLength: z.number().int().min(1).max(5000).optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    integerOnly: z.boolean().optional(),
    minSelections: z.number().int().min(0).max(50).optional(),
    maxSelections: z.number().int().min(1).max(50).optional(),
  })
  .strict();

export type DeclarativeValidationRules = z.infer<typeof declarativeValidationRulesSchema>;

export const customFormFieldDefinitionSchema = z.object({
  fieldKey: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9_]{1,63}$/, 'Field key must be lowercase alphanumeric/underscore.'),
  label: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((v) => !UNSAFE_HTML_RE.test(v), 'HTML tags are not allowed in question labels.'),
  helpText: z
    .string()
    .trim()
    .max(300)
    .optional()
    .default('')
    .refine((v) => !UNSAFE_HTML_RE.test(v), 'HTML tags are not allowed in help text.'),
  fieldType: z.enum(CUSTOM_FIELD_TYPES),
  isRequired: z.boolean().default(false),
  options: z.array(z.string().trim().min(1).max(150)).max(50).optional().default([]),
  validationRules: declarativeValidationRulesSchema.optional().default({}),
  displayOrder: z.number().int().min(0).max(500).default(0),
});

export type CustomFormFieldDefinition = z.infer<typeof customFormFieldDefinitionSchema>;

export interface StoredFormField {
  id: string;
  form_version_id: string;
  field_key: string;
  label: string;
  help_text: string;
  field_type: CustomFieldType;
  is_required: boolean;
  options_json: string[];
  validation_rules_json: DeclarativeValidationRules;
  display_order: number;
}

export const conditionalProfileSchema = z
  .object({
    yearOfStudy: z.string().trim().max(60).optional(),
    graduationYear: z.coerce.number().int().min(1980).max(2040).optional(),
    yearsOfExperience: z.coerce.number().min(0).max(60).optional(),
  })
  .strict()
  .optional()
  .default({});

export const publicRegistrationPayloadSchema = z
  .object({
    formVersionId: z.string().uuid('A valid formVersionId is required.'),
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(150),
    email: z.string().trim().min(5).max(255),
    phone: z.string().trim().min(7).max(40),
    participantCategory: z.enum(PARTICIPANT_CATEGORIES),
    organizationName: z.string().trim().min(2, 'College, university, or organization is required.').max(200),
    degreeOrDesignation: z.string().trim().min(2, 'Degree, course, or designation is required.').max(200),
    conditionalProfile: conditionalProfileSchema,
    city: z.string().trim().min(2, 'City is required.').max(120),
    registrationSource: z.string().trim().max(120).optional().default(''),
    privacyAcknowledged: z.literal(true, {
      message: 'You must acknowledge the privacy notice to register.',
    }),
    marketingConsent: z.boolean().optional().default(false),
    answers: z.record(z.string(), z.unknown()).optional().default({}),
    // Optional spam honeypot field (must stay empty if sent by clients)
    website: z.string().max(0, 'Invalid submission.').optional(),
  })
  .strict();

export type ValidatedRegistrationInput = z.infer<typeof publicRegistrationPayloadSchema>;

export interface NormalizedRegistrationRequest {
  formVersionId: string;
  fullName: string;
  emailRaw: string;
  emailNormalized: string;
  phoneRaw: string;
  phoneNormalized: string;
  participantCategory: ParticipantCategory;
  organizationName: string;
  degreeOrDesignation: string;
  conditionalProfile: Record<string, unknown>;
  city: string;
  registrationSource: string;
  privacyAcknowledged: true;
  marketingConsent: boolean;
  rawAnswers: Record<string, unknown>;
  requestFingerprintSha256: string;
}

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableCanonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableCanonicalJson(obj[k])}`).join(',')}}`;
}

export function parseAndNormalizeRegistrationInput(rawBody: unknown): NormalizedRegistrationRequest {
  const parsed = publicRegistrationPayloadSchema.safeParse(rawBody);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path.join('.') || 'body';
      fieldErrors[key] = issue.message;
    }
    throw new WorkshopDomainError(
      422,
      'VALIDATION_ERROR',
      'Please check the highlighted registration fields.',
      fieldErrors
    );
  }

  const data = parsed.data;
  const emailNormalized = normalizeEmail(data.email);
  const phoneNormalized = normalizePhoneE164(data.phone);

  // Conditional participant-category validation
  const fieldErrors: Record<string, string> = {};
  if (data.participantCategory === 'student' && !data.conditionalProfile.yearOfStudy) {
    fieldErrors['conditionalProfile.yearOfStudy'] = 'Year of study is required for students.';
  }
  if (data.participantCategory === 'fresher' && data.conditionalProfile.graduationYear === undefined) {
    fieldErrors['conditionalProfile.graduationYear'] = 'Graduation year is required for freshers.';
  }
  if (
    data.participantCategory === 'working_professional' &&
    data.conditionalProfile.yearsOfExperience === undefined
  ) {
    fieldErrors['conditionalProfile.yearsOfExperience'] =
      'Years of experience is required for working professionals.';
  }
  if (Object.keys(fieldErrors).length > 0) {
    throw new WorkshopDomainError(
      422,
      'VALIDATION_ERROR',
      'Please complete the required profile details for your participant category.',
      fieldErrors
    );
  }

  const canonicalObj = {
    formVersionId: data.formVersionId,
    fullName: data.fullName,
    emailNormalized,
    phoneNormalized,
    participantCategory: data.participantCategory,
    organizationName: data.organizationName,
    degreeOrDesignation: data.degreeOrDesignation,
    conditionalProfile: data.conditionalProfile,
    city: data.city,
    registrationSource: data.registrationSource,
    privacyAcknowledged: data.privacyAcknowledged,
    marketingConsent: data.marketingConsent,
    answers: data.answers,
  };

  const requestFingerprintSha256 = crypto
    .createHash('sha256')
    .update(stableCanonicalJson(canonicalObj), 'utf8')
    .digest('hex');

  return {
    formVersionId: data.formVersionId,
    fullName: data.fullName,
    emailRaw: data.email,
    emailNormalized,
    phoneRaw: data.phone,
    phoneNormalized,
    participantCategory: data.participantCategory,
    organizationName: data.organizationName,
    degreeOrDesignation: data.degreeOrDesignation,
    conditionalProfile: data.conditionalProfile,
    city: data.city,
    registrationSource: data.registrationSource,
    privacyAcknowledged: true,
    marketingConsent: data.marketingConsent,
    rawAnswers: data.answers,
    requestFingerprintSha256,
  };
}

export interface ValidatedCustomAnswer {
  formFieldId: string;
  fieldKey: string;
  value: string | number | boolean | string[];
}

export function validateCustomFormAnswers(
  fields: StoredFormField[],
  rawAnswers: Record<string, unknown>
): ValidatedCustomAnswer[] {
  const fieldByKey = new Map(fields.map((f) => [f.field_key, f]));
  const fieldErrors: Record<string, string> = {};

  // Reject unexpected unknown answer keys
  for (const suppliedKey of Object.keys(rawAnswers)) {
    if (!fieldByKey.has(suppliedKey)) {
      fieldErrors[`answers.${suppliedKey}`] = 'Unknown form question key.';
    }
  }

  const validated: ValidatedCustomAnswer[] = [];

  for (const field of fields) {
    const rawVal = rawAnswers[field.field_key];
    const rules = field.validation_rules_json || {};
    const options = Array.isArray(field.options_json) ? field.options_json : [];
    const errorKey = `answers.${field.field_key}`;

    const isEmpty =
      rawVal === undefined ||
      rawVal === null ||
      (typeof rawVal === 'string' && rawVal.trim() === '') ||
      (Array.isArray(rawVal) && rawVal.length === 0);

    if (isEmpty) {
      if (field.is_required) {
        fieldErrors[errorKey] = `${field.label} is required.`;
      }
      continue;
    }

    switch (field.field_type) {
      case 'short_text':
      case 'long_text': {
        if (typeof rawVal !== 'string') {
          fieldErrors[errorKey] = `${field.label} must be text.`;
          break;
        }
        const text = rawVal.trim();
        const maxLen = rules.maxLength ?? (field.field_type === 'short_text' ? 300 : 2000);
        const minLen = rules.minLength ?? 0;
        if (text.length < minLen) {
          fieldErrors[errorKey] = `${field.label} must be at least ${minLen} characters.`;
          break;
        }
        if (text.length > maxLen) {
          fieldErrors[errorKey] = `${field.label} must not exceed ${maxLen} characters.`;
          break;
        }
        validated.push({ formFieldId: field.id, fieldKey: field.field_key, value: text });
        break;
      }

      case 'dropdown':
      case 'radio': {
        if (typeof rawVal !== 'string' || !options.includes(rawVal)) {
          fieldErrors[errorKey] = `Invalid option selected for ${field.label}.`;
          break;
        }
        validated.push({ formFieldId: field.id, fieldKey: field.field_key, value: rawVal });
        break;
      }

      case 'checkbox_multi': {
        if (!Array.isArray(rawVal) || rawVal.some((v) => typeof v !== 'string')) {
          fieldErrors[errorKey] = `${field.label} must be a list of selected options.`;
          break;
        }
        const deduped = Array.from(new Set(rawVal as string[]));
        if (deduped.some((v) => !options.includes(v))) {
          fieldErrors[errorKey] = `One or more invalid options selected for ${field.label}.`;
          break;
        }
        if (rules.minSelections !== undefined && deduped.length < rules.minSelections) {
          fieldErrors[errorKey] = `Select at least ${rules.minSelections} option(s) for ${field.label}.`;
          break;
        }
        if (rules.maxSelections !== undefined && deduped.length > rules.maxSelections) {
          fieldErrors[errorKey] = `Select at most ${rules.maxSelections} option(s) for ${field.label}.`;
          break;
        }
        validated.push({ formFieldId: field.id, fieldKey: field.field_key, value: deduped });
        break;
      }

      case 'number': {
        const num = typeof rawVal === 'number' ? rawVal : Number(rawVal);
        if (typeof rawVal === 'boolean' || !Number.isFinite(num)) {
          fieldErrors[errorKey] = `${field.label} must be a valid number.`;
          break;
        }
        if (rules.integerOnly && !Number.isInteger(num)) {
          fieldErrors[errorKey] = `${field.label} must be a whole number.`;
          break;
        }
        if (rules.min !== undefined && num < rules.min) {
          fieldErrors[errorKey] = `${field.label} must be at least ${rules.min}.`;
          break;
        }
        if (rules.max !== undefined && num > rules.max) {
          fieldErrors[errorKey] = `${field.label} must be at most ${rules.max}.`;
          break;
        }
        validated.push({ formFieldId: field.id, fieldKey: field.field_key, value: num });
        break;
      }

      case 'yes_no': {
        let boolVal: boolean | null = null;
        if (typeof rawVal === 'boolean') boolVal = rawVal;
        else if (rawVal === 'yes' || rawVal === 'true') boolVal = true;
        else if (rawVal === 'no' || rawVal === 'false') boolVal = false;
        if (boolVal === null) {
          fieldErrors[errorKey] = `${field.label} must be Yes or No.`;
          break;
        }
        validated.push({ formFieldId: field.id, fieldKey: field.field_key, value: boolVal });
        break;
      }
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw new WorkshopDomainError(
      422,
      'CUSTOM_FORM_VALIDATION_ERROR',
      'One or more custom registration questions are invalid.',
      fieldErrors
    );
  }

  return validated;
}

export const confirmationLookupSchema = z
  .object({
    confirmationToken: z
      .string()
      .trim()
      .min(32, 'Invalid confirmation token.')
      .max(128, 'Invalid confirmation token.'),
  })
  .strict();
