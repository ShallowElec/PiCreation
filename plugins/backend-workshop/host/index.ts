import type { PluginContext } from '@picreation/plugin-api'
import { clean } from './clean.ts'
import { grade } from './grade.ts'
import { ink } from './ink.ts'
import { keyer } from './keyer.ts'
import { manga } from './manga.ts'
import { matte } from './matte.ts'
import { pins } from './pins.ts'
import { tryon } from './tryon.ts'
import { tween } from './tween.ts'
import { vector } from './vector.ts'
import { workshop } from './workshop.ts'

export function activate(context: PluginContext): void {
  workshop(context, [ink, pins, vector, grade, tryon, matte, clean, manga, tween, keyer])
}
