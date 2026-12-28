import { AsyncLocalStorage } from 'node:async_hooks';
import type { InputPlan } from '../../core/inputPolicyTypes.js';

/** The plan of the action under way: what its pointer, its keys and its pauses go by (#101). */
export const inputPlans = new AsyncLocalStorage<InputPlan>();
/** Nobody watches how this input arrives: no trajectory, no pause. */
export const briskInput = () => inputPlans.getStore()?.pace === 'brisk';
