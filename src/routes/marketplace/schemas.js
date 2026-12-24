import { config, isCurrencyCode } from '../../config/index.js';
import { groupTypes as groupTypeOptions, reportCategories, reportTargetTypes } from '../../config/referenceData.js';
import { containsContactDetails } from '../../utils/contactDetails.js';
import { z } from 'zod';

export const reportSchema = z.object({
  target_type: z.enum(reportTargetTypes.map((item) => item.value), { error: 'Choose what you are reporting.' }),
  target_id: z.uuid('Choose a valid item to report.'),
  category: z.enum(reportCategories.map((item) => item.value), { error: 'Choose a report reason.' }),
  details: z.string().trim().max(2000).nullish().transform((value) => value || null),
});
export const languageTagSchema = z.string().trim().min(2)
  .refine((tag) => { try { return Intl.getCanonicalLocales(tag).length === 1; } catch { return false; } }, 'Use valid BCP 47 language tags.')
  .transform((tag) => Intl.getCanonicalLocales(tag)[0]);
export const sellerSettingsSchema = z.object({
  accepting_requests: z.boolean(),
  handled_group_types: z.array(z.enum(groupTypeOptions.map((type) => type.value))).max(groupTypeOptions.length).default([]).transform((items) => [...new Set(items)]),
  minimum_group_size: z.number().int().min(1).max(32767).nullish().transform((value) => value ?? null),
  budget_min_minor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish().transform((value) => value ?? null),
  budget_max_minor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish().transform((value) => value ?? null),
  budget_currency: z.string().trim().toUpperCase().refine(isCurrencyCode, 'Use an ISO 4217 currency code.').nullish().transform((value) => value ?? null),
  languages: z.array(languageTagSchema).default([]).transform((items) => [...new Set(items)]),
}).superRefine((settings, context) => {
  if ((settings.budget_min_minor == null) !== (settings.budget_max_minor == null)) context.addIssue({ code: 'custom', message: 'Provide both budget bounds or neither.', path: ['budget_min_minor'] });
  if (settings.budget_min_minor != null && (settings.budget_max_minor < settings.budget_min_minor || !settings.budget_currency)) context.addIssue({ code: 'custom', message: 'Budget requires an ordered range and currency.', path: ['budget_max_minor'] });
});
export const offerLibrarySchema = z.object({
  library_type: z.enum(['draft', 'template']),
  name: z.string().trim().min(1).max(80),
  payload: z.record(z.string(), z.unknown()),
});
export const requestTemplateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  source_request_id: z.uuid(),
});


export const tripChangeSchema = z.object({
  response_deadline: z.string().nullish().transform((value) => value || null),
  note: z.string().trim().max(500, 'Keep the change note under 500 characters.').nullish().transform((value) => value || null),
  trip_version: z.number({ error: 'Send the trip version you are changing.' }).int().positive(),
});
export const deadlineExtensionSchema = z.object({
  response_deadline: z.string().min(1),
  note: z.string().trim().max(500).nullish().transform((value) => value || null),
});
export const cancelRequestSchema = z.object({
  note: z.string().trim().max(500).nullish().transform((value) => value || null),
}).refine((input) => !containsContactDetails(input.note), 'Remove contact details and external links from the cancellation note.');

export const awardSelectionSchema = z.object({
  offer_id: z.uuid('Choose an offer to award.'),
  offer_option_id: z.uuid('Choose a valid offer option, or leave it empty for the main option.').nullish().transform((value) => value ?? null),
});

// `offer_id` alone awards one seller; `selections` splits the trip across several sellers in one decision.
export const awardSchema = z.object({
  selections: z.array(awardSelectionSchema).min(1, 'Choose an offer to award.')
    .max(config.awards.maxPerRequest, `Award at most ${config.awards.maxPerRequest} sellers on one request.`).optional(),
  offer_id: z.uuid('Choose an offer to award.').optional(),
  offer_option_id: z.uuid('Choose a valid offer option, or leave it empty for the main option.').nullish(),
  not_selected_reason: z.string().trim().max(300, 'Keep the not-selected reason under 300 characters.').nullish().transform((value) => value || null),
}).transform((input) => ({
  selections: input.selections ?? (input.offer_id ? [{ offer_id: input.offer_id, offer_option_id: input.offer_option_id ?? null }] : []),
  notSelectedReason: input.not_selected_reason,
})).refine((input) => input.selections.length > 0, 'Choose an offer to award.')
  .refine((input) => new Set(input.selections.map((item) => item.offer_id)).size === input.selections.length, 'Choose each offer only once.');

export const undoAwardSchema = z.object({
  reason: z.string().trim().max(300, 'Keep the reason under 300 characters.').nullish().transform((value) => value || null),
}).refine((input) => !containsContactDetails(input.reason), 'Remove contact details and external links from the reason.');
export const aviatCrmExportSchema = z.object({
  api_base_url: z.string().trim().url().max(500),
  access_token: z.string().trim().min(1).max(4096).refine((value) => !/[\r\n]/.test(value), 'Access token is invalid.'),
  offer_option_id: z.uuid().nullish().transform((value) => value ?? null),
  markup_percentage: z.number().finite().nonnegative(),
});
