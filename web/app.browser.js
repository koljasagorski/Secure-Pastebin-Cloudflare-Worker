import { decrypt, decryptFiles, checkFiles, authProof, createPassphrase, forgetPassword, parseFragment, readMessage, textLimit } from '/crypto.browser.js';
import { ApiError, createPaste, fetchPaste, post, retry } from '/client.browser.js';
import { createRequestKeys, sealAnswer, openAnswer, askFragment, boxFragment, parseRequest } from '/request.browser.js';
import { renderMarkdown, format } from '/markdown.browser.js';
import { renderQr } from '/qr.browser.js';

const $ = id => document.getElementById(id);
const views = ['createView', 'resultBox', 'openView', 'passwordPrompt', 'decryptView', 'requestView', 'inboxView', 'answeredView'];
const fields = ['content', 'passwordInput', 'decryptPassword', 'shareUrl', 'shortUrl', 'sharePassphrase', 'askUrl', 'boxUrl'];
let link = null;
let pendingData = null;
let selectedFiles = [];
let textTime = null; // The lifetime chosen for a text, while files that cannot have it are selected.
let suggested = '';
let previewing = false;
let openedFiles = [];
let viewVersion = 0;
let answering = null; // The request that the next message answers.
let box = null; // The own request that this page is waiting for.
let boxTimer;
let replying = false;
const TITLE = document.title;
const START = [[...$('pageTitle').childNodes], $('pageDescription').textContent];

function setView(view, title, description) {
  // The message stays visible above its reply. A one-time message could not be opened again.
  for (const id of views) $(id).hidden = id !== view && !(replying && id === 'decryptView');
  if (title) $('pageTitle').textContent = title;
  if (description) $('pageDescription').textContent = description;
}
function showError(message, recover = false) {
  $('errorDisplay').hidden = false;
  $('errorMessage').textContent = message;
  $('recoveryLink').hidden = !recover;
  // The button that led here can be far below, for example under a long message.
  $('errorDisplay').scrollIntoView({ block: 'nearest' });
}
const sentence = text => text.replace(/[.\s]*$/, '.');
function clearError() {
  $('errorDisplay').hidden = true;
  $('recoveryLink').hidden = true;
}
function formatSize(bytes) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}
function formatDate(time) {
  return new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
function totalSize(files) {
  return files.reduce((sum, file) => sum + file.size, 0);
}
// File names are untrusted: they are only ever set as text.
function fileRow(name, size, action, onClick) {
  const row = document.createElement('li');
  const info = document.createElement('span');
  info.className = 'file-info';
  info.dir = 'auto';
  info.textContent = `${name} · ${formatSize(size)}`;
  row.append(info);
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'text-button';
    button.textContent = action;
    button.setAttribute('aria-label', `${action} ${name}`);
    button.addEventListener('click', onClick);
    row.append(button);
  }
  return row;
}
function updateFileMode() {
  const file = selectedFiles.length > 0;
  // Files are kept for 1 hour to 2 days. The lifetime of the text comes back when they are removed.
  const time = $('expiresIn');
  for (const option of time.querySelectorAll('[data-text-only]')) option.hidden = option.disabled = file;
  if (file && time.selectedOptions[0]?.disabled) {
    textTime = time.value;
    time.value = Number(textTime) < 3600 ? '3600' : '172800';
  } else if (!file && textTime) {
    time.value = textTime;
    textTime = null;
  }
  const editing = document.activeElement === $('content');
  $('content').disabled = file;
  // A disabled field loses the focus, and the keyboard would start again at the top of the page.
  if (file && editing) $('fileInput').focus();
  $('clearFileBtn').hidden = !file;
  $('fileLabel').textContent = file ? 'Add more files' : 'Attach files instead';
  $('fileHint').textContent = file
    ? `${selectedFiles.length} ${selectedFiles.length === 1 ? 'file' : 'files'} selected.${$('content').value.trim() ? ' The text above is not sent.' : ''}${textTime ? ` Files are kept for 1 hour to 2 days, so they will be available for ${time.selectedOptions[0].textContent}.` : ''}`
    : 'Or drop or paste them here. Up to 1 GB, kept for at most 48 hours.';
  $('selectedFiles').hidden = !file;
  $('selectedFiles').replaceChildren(...selectedFiles.map(item => fileRow(item.name, item.size, 'Remove', () => {
    selectedFiles = selectedFiles.filter(other => other !== item);
    clearError();
    updateFileMode();
    $('fileInput').focus();
  })));
  updateEditor();
}
// An answer goes to the person who asked, who can open it once. It needs neither a password nor a link.
function updateSettings() {
  for (const id of ['readsSetting', 'passwordSetting', 'requestTeaser']) $(id).hidden = Boolean(answering);
  $('requestTeaser').hidden ||= replying;
  $('btnText').textContent = answering ? 'Send answer' : 'Create private link';
  $('createNote').textContent = answering ? 'Encrypted for the person who asked. There is no link to pass on.'
    : 'Only the full link can unlock your message. Keep it somewhere safe.';
}
// Formatting and its preview are for text. Files have neither.
function updateEditor() {
  const file = selectedFiles.length > 0;
  const markdown = $('markdown').checked && !file;
  previewing &&= markdown;
  $('markdownToggle').hidden = file;
  $('formatBar').hidden = !markdown;
  for (const button of document.querySelectorAll('[data-format]')) button.hidden = previewing;
  $('previewBtn').textContent = previewing ? 'Edit' : 'Preview';
  $('content').hidden = previewing;
  $('preview').hidden = !previewing;
  $('preview').replaceChildren();
  const fits = updateSize();
  if (!previewing) return;
  if (!fits) $('preview').textContent = 'This message is too long.';
  else if ($('content').value.trim()) $('preview').append(renderMarkdown($('content').value));
  else $('preview').textContent = 'Nothing to preview yet.';
}
function updateSize() {
  if (selectedFiles.length) {
    $('byteCount').textContent = `${formatSize(totalSize(selectedFiles))} / 1 GB`;
    $('byteCount').classList.remove('over-limit');
    return true;
  }
  const bytes = new TextEncoder().encode($('content').value).length;
  $('byteCount').textContent = `${bytes ? (bytes / 1024).toFixed(1) : '0'} / 64 KiB`;
  const fits = bytes <= textLimit($('markdown').checked);
  $('byteCount').classList.toggle('over-limit', !fits);
  $('content').setAttribute('aria-invalid', String(!fits));
  return fits;
}

// Sends encrypted files. fetch cannot tell how much of them has been sent.
function sendBytes(url, bytes, headers, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', url);
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
    request.upload.onprogress = event => onProgress(event.loaded);
    request.onload = () => {
      let data = {};
      try { data = JSON.parse(request.responseText); } catch { /* Non-JSON edge errors fall through. */ }
      if (request.status >= 200 && request.status < 300) resolve(data);
      else reject(new ApiError(data.error || 'Upload failed', request.status));
    };
    request.onerror = () => reject(new Error('Upload failed. Check your connection and try again.'));
    request.send(bytes);
  });
}

$('content').addEventListener('input', updateSize);
$('markdown').addEventListener('change', updateEditor);
$('previewBtn').addEventListener('click', () => {
  previewing = !previewing;
  updateEditor();
  if (!previewing) $('content').focus();
});
for (const button of document.querySelectorAll('[data-format]')) {
  button.addEventListener('click', () => {
    const field = $('content');
    const change = format(button.dataset.format, field.value, field.selectionStart, field.selectionEnd);
    field.focus();
    field.setSelectionRange(change.start, change.end);
    // insertText keeps undo working. setRangeText is for browsers that do not support it here.
    if (!document.execCommand('insertText', false, change.text)) field.setRangeText(change.text);
    field.setSelectionRange(change.from, change.to);
    updateSize();
  });
}
// A browser can restore the switches when the page is reloaded.
updateEditor();
$('passwordWrapper').hidden = !$('enablePassword').checked;
$('expiresIn').addEventListener('change', () => {
  textTime = null;
  updateFileMode();
});
// Each selection adds to the list. Matching names and dates do not prove that two files are the same, so both stay.
function addFiles(added) {
  clearError();
  if (!added.length) return;
  try {
    const files = [...selectedFiles, ...added];
    checkFiles(files);
    selectedFiles = files;
  } catch (error) { showError(`${error.message}. The new selection was not added.`); }
  updateFileMode();
}
$('fileInput').addEventListener('change', () => {
  const added = [...$('fileInput').files];
  $('fileInput').value = '';
  addFiles(added);
});
const acceptsFiles = () => !$('createView').hidden && !$('createFields').disabled;
// These listen to the whole window. A browser would otherwise open a file that is dropped next to the editor,
// and the message would be lost.
for (const type of ['dragenter', 'dragover']) {
  window.addEventListener(type, event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = acceptsFiles() ? 'copy' : 'none';
    $('composer').classList.toggle('dropping', acceptsFiles());
  });
}
window.addEventListener('dragleave', event => { if (!event.relatedTarget) $('composer').classList.remove('dropping'); });
window.addEventListener('drop', event => {
  $('composer').classList.remove('dropping');
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  if (!acceptsFiles()) return;
  if ([...event.dataTransfer.items].some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
    showError('Folders cannot be attached. Pack the folder into a ZIP file first.');
  } else { addFiles([...event.dataTransfer.files]); }
});
document.addEventListener('paste', event => {
  const files = [...event.clipboardData?.files ?? []];
  if (!files.length || !acceptsFiles()) return;
  // Some programs copy text together with a picture of it, and then the text is meant. macOS adds the names of copied files.
  const lines = event.clipboardData.getData('text/plain').split(/[\r\n]+/).filter(Boolean);
  if (lines.some(line => !files.some(file => file.name === line))) return;
  event.preventDefault();
  addFiles(files);
});
$('clearFileBtn').addEventListener('click', () => {
  selectedFiles = [];
  clearError();
  updateFileMode();
  $('fileInput').focus();
});
$('skipLink').addEventListener('click', event => {
  event.preventDefault();
  $('main').focus();
});
$('enablePassword').addEventListener('change', () => {
  $('passwordWrapper').hidden = !$('enablePassword').checked;
  if ($('enablePassword').checked) $('passwordInput').focus();
  else { $('passwordInput').value = ''; $('enableShort').checked = false; showSuggestion(''); }
});
// The suggested passphrase is readable, so the sender can pass it on. Typing a password discards it.
function showSuggestion(passphrase) {
  suggested = passphrase;
  $('suggestion').textContent = passphrase;
  $('suggestion').hidden = !passphrase;
}
$('suggestBtn').addEventListener('click', () => {
  showSuggestion(createPassphrase());
  $('passwordInput').value = suggested;
});
$('passwordInput').addEventListener('input', () => showSuggestion(''));

$('createView').addEventListener('submit', async event => {
  event.preventDefault();
  clearError();
  if ($('createFields').disabled) return;
  const currentVersion = viewVersion;
  const request = answering;
  const files = selectedFiles;
  const password = $('enablePassword').checked && !request ? $('passwordInput').value : null;
  const maxReads = request ? 1 : Number($('maxReads').value) || null;
  const paste = {
    text: $('content').value, markdown: $('markdown').checked, files, password, maxReads,
    expiresIn: Number($('expiresIn').value), short: password !== null && $('enableShort').checked,
  };
  // Status 0 is never tried again.
  const checkView = () => { if (currentVersion !== viewVersion) throw new ApiError('Cancelled', 0); };
  $('createFields').disabled = $('requestBtn').disabled = true;
  $('createView').setAttribute('aria-busy', 'true');
  $('btnText').textContent = 'Encrypting…';
  try {
    const result = await createPaste(paste, {
      // Another link can be opened during an upload. The rest of it is then not sent.
      send: (...part) => {
        checkView();
        return sendBytes(...part);
      },
      onSend: () => {
        checkView();
        $('btnText').textContent = request ? 'Sending…' : 'Creating link…';
      },
      onProgress: fraction => { if (currentVersion === viewVersion) $('btnText').textContent = `Uploading… ${Math.round(fraction * 100)}%`; },
    });
    checkView();
    if (request) {
      // The time is part of the encrypted answer, because the server does not know which message belongs to it.
      const answer = await sealAnswer(request.publicKey, `${result.expiresAt}:${result.fragment.slice(1)}`);
      await retry(() => post(`/api/request/${request.id}/answer`, { answer }));
      checkView();
    }
    $('content').value = '';
    $('passwordInput').value = '';
    $('enableShort').checked = false;
    selectedFiles = [];
    previewing = false;
    updateFileMode();
    if (request) {
      answering = null;
      history.replaceState(null, '', '/');
      $('answerExpiry').textContent = formatDate(result.expiresAt);
      setView('answeredView', 'Sent.', 'Nobody else can read it, not even this website.');
      $('answeredTitle').focus();
      return;
    }
    hideQr();
    $('copyStatus').textContent = '';
    $('shortBox').hidden = !result.shortCode;
    $('shortUrl').value = result.shortCode ? `${location.origin}/${result.shortCode}` : '';
    $('shareUrl').value = `${location.origin}/${result.fragment}`;
    $('expiryTime').textContent = formatDate(result.expiresAt);
    $('readingMode').textContent = maxReads === 1 ? 'One-time retrieval' : maxReads ? `Up to ${maxReads} times` : 'Until the link expires';
    $('passphraseBox').hidden = !suggested;
    $('sharePassphrase').value = suggested;
    showSuggestion('');
    $('passwordNotice').hidden = !result.hasPassword;
    const subject = files.length > 1 ? 'Your files are' : files.length ? 'Your file is' : 'Your message is';
    setView('resultBox', 'Ready to share.', `${subject} encrypted. The next step is yours.`);
    $('resultTitle').focus();
  } catch (error) { if (currentVersion === viewVersion) showError(error.message); }
  finally {
    // Otherwise reset() has already prepared the form for something else.
    if (currentVersion === viewVersion) {
      forgetPassword();
      releaseForm();
    }
  }
});
function releaseForm() {
  $('createFields').disabled = $('requestBtn').disabled = false;
  $('createView').setAttribute('aria-busy', 'false');
  updateSettings();
}

// A one-time message cannot be opened again. If formatting ever fails, its text is shown as it is.
function showFormatted(text) {
  try {
    $('renderedContent').replaceChildren(renderMarkdown(text));
    return true;
  } catch { return false; }
}
function showSource(source) {
  $('decryptedContent').hidden = !source;
  $('renderedContent').hidden = source;
  $('sourceBtn').textContent = source ? 'Show formatted' : 'Show source';
}
$('sourceBtn').addEventListener('click', () => showSource($('decryptedContent').hidden));

async function reveal(password = null) {
  const currentLink = link;
  const currentData = pendingData;
  // Short links carry no key. Their salt comes from the server and the password does the rest.
  const secret = currentLink.short ? currentData.salt : currentLink.secret;
  const kdf = currentLink.short ? currentData.kdf : currentLink.kdf;
  const message = currentData.file ? null : readMessage(await decrypt(currentData.data, secret, password, kdf));
  const opened = currentData.file ? await decryptFiles(currentData, currentData.bytes, secret, password, kdf) : null;
  // A fragment change during decryption must not reveal a previous message.
  if (link !== currentLink || pendingData !== currentData) return;
  $('copyMessageBtn').hidden = Boolean(opened);
  $('fileResult').hidden = !opened;
  openedFiles = opened ?? [];
  const several = openedFiles.length > 1;
  $('openedFiles').replaceChildren(...openedFiles.map(file =>
    fileRow(file.name, file.data.size, several && 'Download', () => download(file))));
  $('downloadLabel').textContent = several ? `Download all ${openedFiles.length} files` : 'Download file';
  if (message) $('decryptedContent').textContent = message.text;
  $('sourceBtn').hidden = !(message?.markdown && showFormatted(message.text));
  showSource($('sourceBtn').hidden);
  if (opened) $('decryptedContent').hidden = true;
  $('burnNotice').hidden = !currentData.burnAfterRead;
  $('readsNotice').hidden = !currentData.readsLeft;
  $('readsNotice').textContent = `This message can be opened ${currentData.readsLeft === 1 ? 'one more time' : `${currentData.readsLeft} more times`}.`;
  $('replyBtn').hidden = $('newBtn').hidden = false;
  $('decryptPassword').value = '';
  pendingData = null;
  link = null;
  closeBox();
  history.replaceState(null, '', '/');
  setView('decryptView', several ? 'Files for you.' : opened ? 'A file for you.' : 'A note for you.', 'Decrypted here, in your browser.');
  $('messageTitle').focus();
}

// Retrieves the message of the current link and shows it, or asks for its password first.
async function openLink(button) {
  const currentLink = link;
  const panel = button.closest('section');
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Opening…';
  panel.setAttribute('aria-busy', 'true');
  try {
    // Never retrieve ciphertext on page load: link previews must not burn a paste.
    if (currentLink.short) {
      // Short links first fetch only the public salt and derivation method. The message is released after the password proof.
      const { salt, kdf } = await fetchPaste(`/api/short/${currentLink.short}`, {});
      if (link !== currentLink) return;
      pendingData = { locked: true, salt, kdf };
      history.replaceState(null, '', '/');
      setView('passwordPrompt');
      $('decryptPassword').focus();
      return;
    }
    const data = await fetchPaste(`/api/read/${currentLink.id}`, currentLink.readToken ? { readToken: currentLink.readToken } : {},
      fraction => { if (link === currentLink) button.textContent = `Opening… ${Math.round(fraction * 100)}%`; });
    if (link !== currentLink) return;
    pendingData = data;
    if (link.hasPassword !== data.hasPassword) throw new Error('The link does not match this message');
    // The key is needed only in memory now, including during password retries.
    history.replaceState(null, '', '/');
    if (link.hasPassword) {
      setView('passwordPrompt');
      $('decryptPassword').focus();
    } else { await reveal(); }
  } catch (error) {
    if (link !== currentLink) return;
    // As long as nothing has arrived, the same link can be tried again. Only "not found" is final.
    const again = !pendingData && error.status !== 404;
    showError(error.status === 429 ? error.message : again
      ? `${sentence(error.message)} Try again. If that does not help and this was a one-time message, ask the sender for a new link.`
      : `${sentence(error.message)} If this was a one-time message, ask the sender for a new link.`, !again);
    button.disabled = !again;
    button.textContent = again ? label : 'Unable to open';
  } finally { panel.setAttribute('aria-busy', 'false'); }
}
$('openBtn').addEventListener('click', () => {
  clearError();
  if (link && !$('openBtn').disabled) openLink($('openBtn'));
});

$('unlockForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (!pendingData || !link || $('decryptBtn').disabled) return;
  const currentLink = link;
  $('passwordError').hidden = true;
  $('decryptPassword').removeAttribute('aria-invalid');
  $('decryptBtn').disabled = true;
  $('decryptBtnText').textContent = 'Decrypting…';
  $('unlockForm').setAttribute('aria-busy', 'true');
  try {
    const password = $('decryptPassword').value;
    if (pendingData.locked) {
      // A wrong password fails here and leaves the message untouched on the server.
      // After ten wrong passwords the server locks the short link.
      const { salt, kdf } = pendingData;
      const { proof } = await authProof(password, salt, kdf);
      const data = await fetchPaste(`/api/short/${currentLink.short}`, { proof },
        fraction => { if (link === currentLink) $('decryptBtnText').textContent = `Opening… ${Math.round(fraction * 100)}%`; });
      if (link !== currentLink) return;
      pendingData = { ...data, kdf };
    }
    await reveal(password);
  } catch (error) {
    if (link !== currentLink) return;
    // Too many requests or a lost connection say nothing about the password.
    $('passwordError').textContent = error.name !== 'OperationError' && error.status !== 404 ? sentence(error.message)
      : currentLink.short && pendingData?.locked
      ? 'That password didn’t unlock the message, or it is no longer available. Short links stop working after ten wrong passwords. Ask the sender for the full link if you are sure the password is right.'
      : 'That password didn’t unlock the message. Check with the sender and try again in this tab.';
    $('passwordError').hidden = false;
    $('decryptPassword').setAttribute('aria-invalid', 'true');
    $('decryptPassword').focus();
  } finally {
    forgetPassword();
    $('decryptBtn').disabled = false;
    $('decryptBtnText').textContent = 'Unlock message';
    $('unlockForm').setAttribute('aria-busy', 'false');
  }
});

$('replyBtn').addEventListener('click', () => {
  // A draft from before the message was opened does not belong into the reply.
  selectedFiles = [];
  previewing = false;
  $('content').value = $('passwordInput').value = '';
  showSuggestion('');
  updateFileMode();
  replying = true;
  $('replyBtn').hidden = $('newBtn').hidden = true;
  updateSettings();
  setView('createView', 'Write back.', 'Your reply gets a link of its own. The message stays here until you close this page.');
  $('content').focus();
});

// "Ask for a secret": see request.browser.js.
$('requestBtn').addEventListener('click', () => {
  clearError();
  setView('requestView', 'Ask for a secret.', 'Someone gives you a password or a file, and only you can read it.');
  $('requestTitle').focus();
});
$('requestBackBtn').addEventListener('click', () => {
  clearError();
  setView('createView');
  $('pageTitle').replaceChildren(...START[0]);
  $('pageDescription').textContent = START[1];
  $('requestBtn').focus();
});
$('requestForm').addEventListener('submit', async event => {
  event.preventDefault();
  clearError();
  if ($('requestCreateBtn').disabled) return;
  const currentVersion = viewVersion;
  $('requestCreateBtn').disabled = true;
  try {
    const keys = await createRequestKeys();
    const { id } = await (await post('/api/request', { expiresIn: Number($('requestExpiresIn').value), readTokenHash: keys.readTokenHash })).json();
    if (currentVersion !== viewVersion) return;
    hideQr();
    $('askUrl').value = `${location.origin}/${askFragment(id, keys)}`;
    $('boxUrl').value = `${location.origin}/${boxFragment(id, keys)}`;
    openBox({ id, ...keys });
    $('inboxTitle').focus();
  } catch (error) { if (currentVersion === viewVersion) showError(error.message); }
  finally { $('requestCreateBtn').disabled = false; }
});

function openBox(request) {
  box = request;
  $('requestLinks').hidden = !$('askUrl').value;
  $('openAnswerBtn').hidden = true;
  $('openAnswerBtn').disabled = false;
  $('openAnswerBtn').textContent = 'Open the answer ↗';
  $('inboxTitle').textContent = 'Waiting for an answer.';
  $('inboxStatus').textContent = 'This page keeps looking for an answer.';
  $('requestExpiry').textContent = '';
  setView('inboxView', 'Your request.', 'Only you can read the answer.');
  checkBox();
}
function closeBox() {
  clearTimeout(boxTimer);
  box = null;
  document.title = TITLE;
}
// Returns the link of the message in an answer, and when that message expires.
async function unsealAnswer(request, answer) {
  const [, expiresAt, fragment] = /^(\d{13}):(.+)$/.exec(await openAnswer(request.privateKey, answer)) ?? [];
  const inner = parseFragment(fragment ?? '');
  // An answer never needs a password. One that asks for it could be an attempt to get to know a password.
  if (inner.hasPassword || !inner.readToken) throw new Error('This is not a valid answer');
  return { inner, expiresAt: Number(expiresAt) };
}
// Looking for an answer does not open it, so this can happen without a click.
async function checkBox() {
  clearTimeout(boxTimer);
  const current = box;
  if (!current || !$('openAnswerBtn').hidden) return;
  try {
    const { answer, expiresAt } = await (await post(`/api/request/${current.id}/read`, { readToken: current.readToken })).json();
    if (box !== current) return;
    if (answer) {
      // The message can expire much earlier than the request. If the answer cannot be read, opening it says why.
      const until = await unsealAnswer(current, answer).then(opened => formatDate(opened.expiresAt), () => '');
      if (box !== current) return;
      $('requestExpiry').textContent = until;
      $('inboxTitle').textContent = 'There is an answer.';
      $('inboxStatus').textContent = `It can be opened only once${until && `, until ${until}`}. Open it when you are ready to save it.`;
      $('openAnswerBtn').hidden = false;
      document.title = 'Answer received. Paste.';
      return;
    }
    $('requestExpiry').textContent = formatDate(expiresAt);
  } catch (error) {
    if (box !== current) return;
    if (error.status === 404) {
      $('inboxTitle').textContent = 'This request is over.';
      $('inboxStatus').textContent = 'It has expired, or the link is not complete. Create a new request to try again.';
      return;
    }
  }
  boxTimer = setTimeout(checkBox, document.hidden ? 60_000 : 15_000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkBox(); });
$('openAnswerBtn').addEventListener('click', async () => {
  clearError();
  const current = box;
  if (!current || $('openAnswerBtn').disabled) return;
  $('openAnswerBtn').disabled = true;
  try {
    const { answer } = await (await post(`/api/request/${current.id}/read`, { readToken: current.readToken })).json();
    const { inner } = await unsealAnswer(current, answer);
    if (box !== current) return;
    link = inner;
  } catch (error) {
    if (box !== current) return;
    showError(error.name === 'OperationError' ? 'This answer cannot be decrypted with your link.' : error.message);
    $('openAnswerBtn').disabled = false;
    return;
  }
  await openLink($('openAnswerBtn'));
});
async function answerRequest(request) {
  answering = request;
  updateSettings();
  $('expiresIn').value = '604800';
  setView('createView', 'Someone asks you for a secret.', 'Write it here or attach a file. Only the person who sent you this link can read it, once.');
  try {
    const { answered } = await (await post(`/api/request/${request.id}`, {})).json();
    if (answering !== request) return;
    if (!answered) return;
    setView(null, 'Already answered.', 'This request has an answer, and it cannot be changed.');
    showError('If that answer was not from you, tell the person who asked.', true);
  } catch (error) {
    if (answering !== request) return;
    if (error.status === 404) setView(null, 'This request is over.', 'Ask the other person for a new link.');
    showError(error.message, error.status === 404);
  }
}

function hideQr() {
  for (const [button, area] of [['qrBtn', 'qr'], ['askQrBtn', 'askQr']]) {
    $(area).hidden = true;
    $(area).replaceChildren();
    $(button).textContent = 'Show QR code';
    $(button).setAttribute('aria-expanded', 'false');
  }
}
for (const [button, area, field] of [['qrBtn', 'qr', 'shareUrl'], ['askQrBtn', 'askQr', 'askUrl']]) {
  $(button).addEventListener('click', () => {
    const show = $(area).hidden;
    hideQr();
    if (!show) return;
    $(area).append(renderQr($(field).value));
    $(area).hidden = false;
    $(button).textContent = 'Hide QR code';
    $(button).setAttribute('aria-expanded', 'true');
  });
}

for (const [button, field, label, copied, status = 'copyStatus'] of [
  ['copyBtn', 'shareUrl', 'Copy link', 'Link copied. Ready to send.'],
  ['copyShortBtn', 'shortUrl', 'Copy short link', 'Short link copied. Ready to send.'],
  ['copyPassphraseBtn', 'sharePassphrase', 'Copy passphrase', 'Passphrase copied. Send it separately from the link.'],
  ['copyAskBtn', 'askUrl', 'Copy link', 'Link copied. Send it to the person you are asking.', 'requestCopyStatus'],
  ['copyBoxBtn', 'boxUrl', 'Copy private link', 'Private link copied. Keep it, and do not send it to anyone.', 'requestCopyStatus'],
]) {
  let copyTimer;
  $(button).addEventListener('click', async () => {
    clearTimeout(copyTimer);
    try {
      await navigator.clipboard.writeText($(field).value);
      $(button).textContent = 'Copied';
      $(status).textContent = copied;
      copyTimer = setTimeout(() => { $(button).textContent = label; }, 2500);
    } catch {
      $(field).focus();
      $(field).select();
      $(status).textContent = 'Copy the selected text manually. Clipboard access is unavailable.';
    }
  });
}
function download(file) {
  // octet-stream makes the browser save the file instead of rendering it.
  const url = URL.createObjectURL(file.data.slice(0, file.data.size, 'application/octet-stream'));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = file.name.replace(/[\\/:*?"<>|]/g, '_') || 'file';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
$('downloadBtn').addEventListener('click', () => {
  // Some browsers drop downloads that start at the same moment.
  openedFiles.forEach((file, index) => setTimeout(() => download(file), index * 250));
});
$('copyMessageBtn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('decryptedContent').textContent);
    $('messageCopyStatus').textContent = 'Message copied.';
  } catch { $('messageCopyStatus').textContent = 'Clipboard access is unavailable. Select and copy the message manually.'; }
});

// Removes the text of the message from the page, including its formatted copies.
function clearMessage() {
  for (const id of ['decryptedContent', 'renderedContent', 'preview']) $(id).replaceChildren();
}

// Forgets everything that belongs to the current message or request.
function reset() {
  viewVersion++;
  forgetPassword();
  pendingData = null;
  openedFiles = [];
  $('openedFiles').replaceChildren();
  link = null;
  answering = null;
  replying = false;
  closeBox();
  for (const id of fields) $(id).value = '';
  showSuggestion('');
  hideQr();
  selectedFiles = [];
  previewing = false;
  textTime = null;
  updateFileMode();
  $('expiresIn').value = '86400';
  releaseForm();
  clearMessage();
  for (const id of ['copyStatus', 'requestCopyStatus', 'messageCopyStatus']) $(id).textContent = '';
}

function openFragment() {
  // /k7m2xq is a short link. Everything else needs a fragment.
  const shortCode = /^\/([2-9a-hj-km-np-z]{6})$/i.exec(location.pathname)?.[1].toLowerCase();
  if (!location.hash && !shortCode) return;
  clearError();
  reset();
  $('passwordError').hidden = true;
  $('decryptPassword').removeAttribute('aria-invalid');
  try {
    const request = location.hash ? parseRequest(location.hash) : null;
    if (request?.publicKey) {
      answerRequest(request);
      return;
    }
    if (request) {
      openBox(request);
      return;
    }
    setView('openView', 'A note for you.', 'Someone shared a private message. Open it when you’re ready.');
    if (shortCode && !location.hash) {
      link = { short: shortCode, hasPassword: true };
      $('openCopy').textContent = 'This message is protected by a password. You will be asked for it next.';
    } else {
      link = parseFragment(location.hash);
      $('openCopy').textContent = 'Your browser will unlock the message using the key in your link.';
    }
    $('openBtn').disabled = false;
    $('openBtn').textContent = 'Open message ↗';
  } catch (error) {
    setView(null, 'This link isn’t complete.', 'Ask the sender to share the full link, including everything after #.');
    showError(error.message, true);
  }
}
window.addEventListener('hashchange', openFragment);
openFragment();

// Clear the document before it can enter the browser's back/forward cache.
window.addEventListener('pagehide', reset);
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

const themePreference = matchMedia('(prefers-color-scheme: dark)');
function updateThemeButton() {
  const dark = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === 'dark' : themePreference.matches;
  $('themeBtn').textContent = dark ? 'Light mode' : 'Dark mode';
  $('themeBtn').setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
}
try {
  const saved = localStorage.getItem('paste-theme');
  if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
} catch { /* Theme selection also works without browser storage. */ }
updateThemeButton();
themePreference.addEventListener('change', updateThemeButton);
$('themeBtn').addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === 'dark' : themePreference.matches;
  const theme = dark ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('paste-theme', theme); } catch { /* Preference is optional. */ }
  updateThemeButton();
});
$('aboutBtn').addEventListener('click', () => $('aboutDialog').showModal());
$('closeAboutBtn').addEventListener('click', () => $('aboutDialog').close());
$('aboutDialog').addEventListener('click', event => {
  if (event.target !== $('aboutDialog')) return;
  const bounds = $('aboutDialog').getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) $('aboutDialog').close();
});
