// Vitest setup for every test file: no test can power off, reboot or suspend this computer (guard.mjs).
import { installGuard, withShims } from './guard.mjs'

installGuard()
process.env.PATH = withShims(process.env.PATH)
