/**
 * Calls on the remote machines this kernel runs pictures on through their workers (`machines/`). All of them are
 * refused while the preference `remoteMachines` is off.
 */
import { z } from 'zod'
import { call, type CallTable } from '../rpc'

/** A machine's id: `m-` and 10 base32 digits the kernel picks, so renaming a machine changes no place a recipe runs on. */
export const MACHINE_ID = /^m-[a-z2-7]{10}$/
const machineId = z.string().regex(MACHINE_ID, 'not a machine')

/**
 * How the kernel reaches a machine's worker. `direct`: at an address it already answers on from here, such as the
 * local end of a tunnel the person keeps open, with the token in its `worker.json`.
 */
export const transportSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('direct'), url: z.url({ protocol: /^https?$/ }), token: z.string().min(1) }),
])
export type TransportConfig = z.infer<typeof transportSchema>

const machineName = z.string().trim().min(1).max(80)

export const newMachineSchema = z.strictObject({
  name: machineName,
  transport: transportSchema,
  /** Paid for by the time it runs, as a rented machine is. */
  billed: z.boolean(),
  /** What an hour of it costs, as the person entered it. */
  rate: z.strictObject({ amount: z.number().nonnegative(), currency: z.string().min(1) }).optional(),
})
export type NewMachine = z.infer<typeof newMachineSchema>

/**
 * Where the kernel is with a machine: reaching it, connected, connection lost and being tried again, disconnected by
 * the person, failed for a reason trying again would not mend, or working for another computer (`by`), which the person
 * may take it over from.
 */
export type MachineState =
  { state: 'connecting' | 'connected' | 'lost' | 'disconnected' } | { state: 'failed'; reason: string } | { state: 'in_use'; by: string }

/** A machine as pages see it: its transport without the token. */
export interface MachineInfo extends Omit<NewMachine, 'transport'> {
  id: string
  transport: { kind: TransportConfig['kind']; url: string }
  state: MachineState
}

export const machinesCalls = {
  machinesList: call('manage').returns<MachineInfo[]>(),
  /** Adds a machine and connects to it. The first one added keeps where each model runs now, as if chosen. */
  machinesAdd: call('manage', newMachineSchema).returns<MachineInfo>(),
  /** Disconnects from a machine and forgets it; the models chosen to run there run where the app finds them again. */
  machinesRemove: call('manage', machineId).returns(),
  machinesRename: call('manage', machineId, machineName).returns(),
  /** Connects to a machine; with `takeOver`, also when another computer is using it, which then can no longer run there. */
  machinesConnect: call('manage', machineId, z.boolean().optional()).returns(),
  /** Stops talking to a machine; what runs there goes on, and its results are fetched once it is connected again. */
  machinesDisconnect: call('manage', machineId).returns(),
} satisfies CallTable
