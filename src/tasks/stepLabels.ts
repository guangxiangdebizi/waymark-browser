/** What another program did over a DevTools lease (#106). */
export const leaseStepLabels: Record<string, string> = {
  'cdp.external.lease': 'An external program took over the profile',
  'cdp.external.navigate': 'An external program opened a page',
  'cdp.external.input': 'An external program used the page',
  'cdp.external.script': 'An external program ran scripts',
  'cdp.external.upload': 'An external program chose files',
  'cdp.external.cookies': 'An external program used cookies',
  'cdp.external.command': 'An external program sent a browser command',
  'cdp.external.end': 'The external program is done'
};

export const neoStepLabels: Record<string, string> = {
  'schedule.run': 'Started a schedule',
  'schedule.stop': 'Stopped a schedule',
  'schedule.save': 'Changed a schedule',
  'schedule.pause': 'Paused a schedule',
  'schedule.resume': 'Resumed a schedule',
  'schedule.trash': 'Moved a schedule to the trash',
  'schedule.restore': 'Restored a schedule',
  'schedule.purge': 'Deleted a schedule for good',
  grep: 'Searched the page',
  upload: 'Selected files for upload',
  diff: 'Compared page snapshots',
  tab_groups: 'Managed tab groups',
  save_skill: 'Saved a skill',
  skills: 'Looked up skills',
  list_skills: 'Looked up skills',
  mark_skill_run: 'Recorded a skill run',
  pdf: 'Saved the page as PDF',
  windows: 'Managed browser windows',
  history: 'Searched browsing history',
  batch: 'Ran micro-action batch',
  profiles: 'Managed browser profiles',
  scripts: 'Ran declarative script'
};
