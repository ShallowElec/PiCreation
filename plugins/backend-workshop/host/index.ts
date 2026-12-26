import type { PluginContext } from '@picreation/plugin-api'
import { clean } from './clean.ts'
import { grade } from './grade.ts'
import { ink } from './ink.ts'
import { keyer } from './keyer.ts'
import { manga } from './manga.ts'
import { matte } from './matte.ts'
import { model3d } from './model3d.ts'
import { pins } from './pins.ts'
import { scene3d } from './scene3d.ts'
import { tryon } from './tryon.ts'
import { tween } from './tween.ts'
import { vector } from './vector.ts'
import { workshop } from './workshop.ts'

export function activate(context: PluginContext): void {
  workshop(context, [ink, pins, vector, grade, tryon, matte, clean, manga, tween, keyer, model3d, scene3d])
}
