// Maps a hook payload (already reduced by agent-cal.sh) to one tracker event.
// Hook names differ per agent (Claude PascalCase, Cursor camelCase), so match loosely.

const WORKING = new Set([
  'pretooluse', 'posttooluse', 'posttoolusefailure',
  'beforeshellexecution', 'aftershellexecution',
  'beforemcpexecution', 'aftermcpexecution',
  'beforereadfile', 'afterfileedit',
  'subagentstart',
]);

const APPROVAL_WORDS = /permission|approv|allow|confirm/i;

export function normalize(p) {
  const hook = String(p.hook || '').toLowerCase().replace(/[^a-z]/g, '');
  const detail = String(p.detail || '').trim();
  const tool = String(p.tool || '').trim();
  const message = String(p.message || '').trim();
  const action = detail ? `${tool ? tool + ': ' : ''}${detail}` : tool;

  if (hook === 'sessionstart') return { event: 'start', text: '' };
  if (hook === 'sessionend') return { event: 'end', text: '' };
  if (hook === 'userpromptsubmit' || hook === 'beforesubmitprompt') {
    return { event: 'prompt', text: String(p.prompt || '').trim() };
  }
  if (hook === 'stop' || hook === 'stopfailure') return { event: 'done', text: message };
  if (hook === 'permissionrequest') {
    return { event: 'needs_approval', text: action || message || 'permission requested' };
  }
  if (hook === 'notification') {
    return APPROVAL_WORDS.test(message)
      ? { event: 'needs_approval', text: message }
      : { event: 'idle', text: message };
  }
  if (hook === 'afteragentresponse') return { event: 'reply', text: '' };   // Cursor: the reply text, as it is written
  if (hook === 'subagentstop') return null;
  // a question or a plan the agent puts to you blocks it as surely as a permission prompt
  if (hook === 'pretooluse' && (tool === 'AskUserQuestion' || tool === 'ExitPlanMode')) {
    return { event: 'needs_approval', text: tool === 'AskUserQuestion' ? 'Asks you a question' : 'Wants you to approve its plan' };
  }
  if (WORKING.has(hook)) return { event: 'working', text: action };
  return { event: 'working', text: action || message };
}
