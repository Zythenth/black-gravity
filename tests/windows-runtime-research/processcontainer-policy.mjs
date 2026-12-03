import path from 'node:path';

export const processContainerPolicy = {
  ui: { disable: false, clipboard: 'none', allowInputInjection: false },
  containment: { type: 'processcontainer', config: {
    ui: { isolation: 'container', desktopSystemControl: false, systemSettings: 'none', ime: false },
  } },
};

export const policyEvidence = {
  requested: processContainerPolicy,
  changesFromDefault: [{
    field: 'ui.disable', before: true, after: false,
    reason: 'Let console Node initialize without the Win32k system-call mitigation.',
    risk: 'Win32k, GDI and permitted window creation become available. Job limits still apply, but no private desktop or window station is requested.',
  }],
  ancestors: {
    enumeratePaths: 'omitted',
    reason: 'The SDK grants query and directory listing together. This kit does not grant listing or file content on ancestors.',
  },
  uiChecks: {
    foreignWindows: 'not-run: the policy retains job-scoped USER handles; this is not a measured visibility result',
    clipboard: 'not-run: the policy explicitly denies read and write',
  },
};

export function windowsAncestors(copy) {
  const ancestors = [];
  let directory = path.win32.dirname(copy);
  while (directory !== copy) {
    ancestors.push(directory);
    copy = directory;
    directory = path.win32.dirname(copy);
  }
  return ancestors;
}
