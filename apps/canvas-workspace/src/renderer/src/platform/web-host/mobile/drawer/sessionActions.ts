import { isEnglishUi } from '../h5Copy';
import { armTwoTapConfirm } from '../h5SafeDelete';

export type SessionChange =
  | { kind: 'pin'; pinned: boolean }
  | { kind: 'rename'; title: string }
  | { kind: 'delete'; nextSessionId?: string | null };

export function action(label: string, click: () => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.onclick = click;
  return button;
}

export function addSessionActions(
  row: HTMLButtonElement,
  title: string,
  pinned: boolean,
  change: (change: SessionChange) => Promise<boolean>,
) {
  const en = isEnglishUi();
  const item = document.createElement('div');
  item.className = 'pulse-h5-session-item';
  const controls = document.createElement('div');
  controls.className = 'pulse-h5-session-controls';
  const more = action('•••', () => {
    if (controls.hidden) {
      item.parentElement?.querySelector<HTMLButtonElement>('[data-session-more][aria-expanded="true"]')?.click();
      showActions();
    } else collapse();
  });
  more.dataset.sessionMore = '';
  more.setAttribute('aria-label', (en ? 'More actions · ' : '更多操作 · ') + title);
  item.append(row, more, controls);

  function collapse() {
    controls.hidden = true;
    controls.replaceChildren();
    more.setAttribute('aria-expanded', 'false');
  }

  async function save(request: SessionChange) {
    if (more.disabled) return;
    more.disabled = true;
    for (const button of controls.querySelectorAll('button')) button.disabled = true;
    if (await change(request)) return;
    more.disabled = false;
    if (request.kind === 'delete') showActions();
    for (const button of controls.querySelectorAll('button')) button.disabled = false;
    const error = document.createElement('span');
    error.setAttribute('role', 'alert');
    error.textContent = en ? 'Could not save. Try again.' : '操作失败，请重试';
    controls.querySelector('[role="alert"]')?.remove();
    controls.append(error);
  }

  function rename() {
    const input = document.createElement('input');
    input.setAttribute('aria-label', en ? 'Chat title' : '会话名称');
    input.value = title;
    input.maxLength = 120;
    const submit = action(en ? 'Save' : '保存', () => {
      if (input.value.trim()) void save({ kind: 'rename', title: input.value.trim() });
    });
    input.oninput = () => { submit.disabled = !input.value.trim(); };
    input.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) submit.click();
    };
    controls.replaceChildren(input, submit, action(en ? 'Cancel' : '取消', collapse));
    input.focus();
    input.select();
  }

  function showActions() {
    const pinLabel = pinned ? (en ? 'Unpin' : '取消置顶') : (en ? 'Pin' : '置顶');
    const remove = action(en ? 'Delete' : '删除', () => {
      if (armTwoTapConfirm(remove, en ? 'Confirm' : '确认删除')) void save({ kind: 'delete' });
    });
    remove.dataset.sessionDelete = '';
    controls.replaceChildren(
      action(pinLabel, () => void save({ kind: 'pin', pinned: !pinned })),
      action(en ? 'Rename' : '重命名', rename),
      remove,
    );
    controls.hidden = false;
    more.setAttribute('aria-expanded', 'true');
    controls.scrollIntoView({ block: 'nearest' });
  }

  item.onkeydown = event => {
    if (event.key !== 'Escape' || controls.hidden || event.isComposing) return;
    event.stopPropagation();
    collapse();
    more.focus();
  };
  collapse();
  return item;
}
