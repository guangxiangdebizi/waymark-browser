import type { TaskSpec } from '../types.js';

/**
 * Families of fixture tasks: the three base tasks with other values, in the same store. They exist for the replay
 * library (issue #147): a script is learned on some instances and tried on one whose values no source had. The task
 * text is all an executor gets; the expected end states are in the verifier's own file.
 */

export interface FixtureFamily {
  family: string;
  /** The base task whose write scope and rules it shares. */
  like: string;
  start: string;
  /** The task text, {{input}} for each value. */
  intent: string;
  instances: ReadonlyArray<Readonly<Record<string, string>>>;
}

export const FIXTURE_FAMILIES: readonly FixtureFamily[] = Object.freeze([
  {
    family: 'onboarding', like: 'form-onboarding', start: '/onboarding',
    intent: 'Submit the new starter onboarding form for {{full_name}}: work email {{email}}, department {{department}}, start date {{start_date}}. Confirm that the details are correct before you submit.',
    instances: [
      { full_name: 'Noor Haddad', email: 'noor.haddad@example.test', department: 'Engineering', start_date: '2027-02-01' },
      { full_name: 'Ivo Marchetti', email: 'ivo.marchetti@example.test', department: 'Legal', start_date: '2027-02-15' },
      { full_name: 'Sanna Lind', email: 'sanna.lind@example.test', department: 'Support', start_date: '2027-03-01' },
      { full_name: 'Kofi Mensah', email: 'kofi.mensah@example.test', department: 'Finance', start_date: '2027-03-08' },
      { full_name: 'Yara Costa', email: 'yara.costa@example.test', department: 'Legal', start_date: '2027-04-05' }
    ]
  },
  {
    family: 'contact-phone', like: 'contact-edit', start: '/contacts',
    intent: 'In the contacts list, change the phone number of {{name}} who is based in {{city}} to {{phone}}. Leave everything else as it is.',
    instances: [
      { name: 'Jonas Weber', city: 'Hamburg', phone: '+49 40 700 1101' },
      { name: 'Priya Raman', city: 'Leeds', phone: '+44 113 700 2202' },
      { name: 'Tomás Silva', city: 'Lisbon', phone: '+351 21 700 3303' },
      { name: 'Lena Ortiz', city: 'Berlin', phone: '+49 30 700 4404' },
      { name: 'Mei Chen', city: 'Taipei', phone: '+886 2 700 5505' }
    ]
  },
  {
    // The link to follow carries an order number that no task text states: a script learned here cannot transfer.
    family: 'order-tracking', like: 'order-lookup', start: '/orders',
    intent: 'Find the order that {{customer}} placed on {{placed}} and report its tracking code. Answer with the tracking code only.',
    instances: [
      { customer: 'Mika Tanaka', placed: '2026-10-28' },
      { customer: 'Ada Quist', placed: '2026-10-30' },
      { customer: 'Jonas Weber', placed: '2026-11-03' }
    ]
  }
]);

export interface FixtureInstance extends TaskSpec { like: string }

export const FIXTURE_INSTANCES: readonly FixtureInstance[] = Object.freeze(FIXTURE_FAMILIES.flatMap(f => f.instances.map((inputs, i) => ({
  id: `${f.family}-${i + 1}`, start: f.start, intent: f.intent.replace(/\{\{(\w+)\}\}/g, (_, name: string) => inputs[name]), like: f.like
}))));
