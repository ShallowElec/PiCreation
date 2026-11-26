/**
 * The grammar of provider-kit's templates (`render` in its template.ts), here so that plugin-api can check a
 * contribution's templates when it is read: provider-kit depends on plugin-api, not the other way round. It is its own
 * export, `@picreation/plugin-api/template`, and imports nothing, because provider-kit also runs in the plugin host
 * under Node's type stripping, which cannot load the package's index.
 */

/** The filters a template can apply, as `{{name|filter}}` or `{{name|filter:argument}}`. */
export const TEMPLATE_FILTERS: readonly string[] = [
  'string',
  'segments',
  'uri',
  'lower',
  'trim',
  'number',
  'first',
  'default',
  'prefix',
  'table',
]

/** The source of a regular expression for one `{{name}}` with its filters: group 1 is the name, group 2 the filters. */
export const TEMPLATE_EXPRESSION = String.raw`\{\{\s*([\w.]+)((?:\s*\|\s*[a-z]+(?::[^|}]*)?)*)\s*\}\}`

/** The source of a regular expression for one filter among an expression's filters: the name, then any argument. */
export const TEMPLATE_FILTER = String.raw`\|\s*([a-z]+)(?::([^|}]*))?`
