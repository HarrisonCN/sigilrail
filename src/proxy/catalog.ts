import type { McpServerConfig, PromptInfo, ResourceInfo, ResourceTemplateInfo, ServerCatalog } from '../utils/types.js';

/** Load only when an upstream exposes resources or prompts beyond its tool catalog. */
export async function listServerCatalog(config: Pick<McpServerConfig, 'id' | 'name'>,
  caps: Record<string, unknown>, previous: ServerCatalog,
  list: (method: string, key: string, changedReason: string) => Promise<Record<string, unknown>[] | undefined>,
): Promise<ServerCatalog> {
  const pick = <T>(o: Record<string, unknown>, keys: string[]): Partial<T> => {
    const out: Record<string, unknown> = {};
    for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
    return out as Partial<T>;
  };
  const owner = { serverId: config.id, serverName: config.name };
  const catalog: ServerCatalog = { resources: [], resourceTemplates: [], prompts: [] };
  if (caps.resources) {
    const resources = await list('resources/list', 'resources', 'resource-catalog-changed');
    if (!resources) catalog.resources = previous.resources;
    else for (const r of resources) {
      if (typeof r.uri !== 'string') continue;
      catalog.resources.push({
        ...pick<ResourceInfo>(r, ['title', 'description', 'mimeType', 'size', 'annotations']),
        uri: r.uri,
        name: typeof r.name === 'string' ? r.name : r.uri,
        ...owner,
      });
    }
    const templates = await list('resources/templates/list', 'resourceTemplates', 'resource-template-catalog-changed');
    if (!templates) catalog.resourceTemplates = previous.resourceTemplates;
    else for (const t of templates) {
      if (typeof t.uriTemplate !== 'string') continue;
      catalog.resourceTemplates.push({
        ...pick<ResourceTemplateInfo>(t, ['title', 'description', 'mimeType', 'annotations']),
        uriTemplate: t.uriTemplate,
        name: typeof t.name === 'string' ? t.name : t.uriTemplate,
        ...owner,
      });
    }
  }
  if (caps.prompts) {
    const prompts = await list('prompts/list', 'prompts', 'prompt-catalog-changed');
    if (!prompts) catalog.prompts = previous.prompts;
    else for (const p of prompts) {
      if (typeof p.name !== 'string') continue;
      catalog.prompts.push({
        ...pick<PromptInfo>(p, ['title', 'description', 'arguments']),
        name: p.name,
        ...owner,
      });
    }
  }
  return catalog;
}
