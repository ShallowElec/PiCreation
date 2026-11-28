import type { StarterPlan } from '@picreation/kernel/shared/firstRun'

/**
 * Where a plan's licence text is read: spdx.org for an SPDX id, or the model's page for a `LicenseRef-…`, a licence
 * SPDX does not list, which the page names. The manifest carries no link of its own (starterPlans in plugin-api).
 */
export function licenceLink({ licence, model }: Pick<StarterPlan, 'licence' | 'model'>): string {
  return licence.id.startsWith('LicenseRef-') ? model.page : `https://spdx.org/licenses/${encodeURIComponent(licence.id)}.html`
}
