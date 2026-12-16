type Selection = { model: string | null; reasoningEffort: string | null };
type CatalogModel = { id: string; unavailableReason?: string | null; efforts: readonly { id: string }[] };
type Catalog = { defaultModel?: string | null; models: readonly CatalogModel[] };

export function reconcileModelSelection(selection: Selection, catalog: Catalog): Selection {
  const available = catalog.models.filter(model => !model.unavailableReason);
  const explicitModel = available.find(model => model.id === selection.model);
  const model = explicitModel ?? available.find(model => model.id === catalog.defaultModel);
  const reasoningEffort = model?.efforts.some(effort => effort.id === selection.reasoningEffort)
    ? selection.reasoningEffort
    : null;
  return { model: explicitModel?.id ?? null, reasoningEffort };
}
