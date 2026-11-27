// The extension's background: a service worker in Chrome and Edge, an event page in Firefox, which has no service
// worker for extensions. Listeners are added at once, as both start it again for an event it listens to.
import { watch } from './capture'

watch()
