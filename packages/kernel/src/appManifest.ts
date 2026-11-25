import { API_VERSION, type Manifest } from '@picreation/plugin-api'

/**
 * What the app itself contributes, declared as a plugin would, so the contributions index holds the app's entries beside
 * the plugins' and reads them first. The app is not a plugin: it is never listed among them, turned off or removed. Its
 * version is the plugin-api's, which its declarations change with; the app's own version can be a nightly one, which a
 * manifest does not take.
 */
export const APP_MANIFEST: Manifest = {
  schemaVersion: 2,
  id: 'picreation.app',
  version: API_VERSION,
  name: 'PiCreation',
  engines: { '@picreation/plugin-api': `^${API_VERSION}` },
}
