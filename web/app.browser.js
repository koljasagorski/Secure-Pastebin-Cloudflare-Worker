import { encrypt, decrypt, encryptFiles, decryptFiles, checkFiles, authProof, createPassphrase, forgetPassword, parseFragment, createReadToken, encode, decode, readMessage, textLimit, KDF } from '/crypto.js';
import { renderMarkdown, format } from '/markdown.browser.js';

const $ = id => document.getElementById(id);
const views = ['createView', 'resultBox', 'openView', 'passwordPrompt', 'decryptView'];
let link = null;
let pendingData = null;
let selectedFiles = [];
let suggested = '';
let previewing = false;
let openedFiles = [];
let viewVersion = 0;

function setView(view, title, description) {
  for (const id of views) $(id).hidden = id !== view;
  if (title) $('pageTitle').textContent = title;
  if (description) $('pageDescription').textContent = description;
}
function showError(message, recover = false) {
  $('errorDisplay').hidden = false;
  $('errorMessage').textContent = message;
  $('recoveryLink').hidden = !recover;
}
function clearError() {
  $('errorDisplay').hidden = true;
  $('recoveryLink').hidden = true;
}
function formatSize(bytes) {
  return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;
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
  $('content').disabled = file;
  $('clearFileBtn').hidden = !file;
  $('fileLabel').textContent = file ? 'Add more files' : 'Attach files instead';
  $('fileHint').textContent = file
    ? `${selectedFiles.length} ${selectedFiles.length === 1 ? 'file' : 'files'} selected`
    : 'Up to 100 MB in total, kept for at most 48 hours.';
  $('selectedFiles').hidden = !file;
  $('selectedFiles').replaceChildren(...selectedFiles.map(item => fileRow(item.name, item.size, 'Remove', () => {
    selectedFiles = selectedFiles.filter(other => other !== item);
    clearError();
    updateFileMode();
    $('fileInput').focus();
  })));
  // Files are kept for at most 48 hours.
  for (const option of document.querySelectorAll('#expiresIn [data-text-only]')) option.hidden = option.disabled = file;
  if ($('expiresIn').selectedOptions[0]?.disabled) $('expiresIn').value = '86400';
  updateEditor();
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
    $('byteCount').textContent = `${formatSize(totalSize(selectedFiles))} / 100 MB`;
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

async function api(path, body) {
  const response = await fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
  });
  if (response.ok && response.headers.get('content-type')?.startsWith('application/octet-stream')) {
    // Files arrive as raw ciphertext, with the IV and options in a header.
    const meta = JSON.parse(new TextDecoder().decode(decode(response.headers.get('x-paste-meta'))));
    return { ...meta, file: true, bytes: await response.arrayBuffer() };
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// One request for all files. XMLHttpRequest is used only because fetch cannot report upload progress.
function uploadFiles(ciphertext, meta, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', '/api/upload');
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    request.setRequestHeader('X-Paste-Meta', encode(new TextEncoder().encode(JSON.stringify(meta))));
    request.upload.onprogress = event => { if (event.lengthComputable) onProgress(event.loaded / event.total); };
    request.onload = () => {
      let data = {};
      try { data = JSON.parse(request.responseText); } catch { /* Non-JSON edge errors fall through. */ }
      if (request.status === 201) resolve(data);
      else reject(new Error(request.status === 413 ? 'The files exceed the 100 MB limit' : data.error || 'Upload failed'));
    };
    request.onerror = () => reject(new Error('Upload failed. Check your connection and try again.'));
    request.send(ciphertext);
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
// A browser can restore the switch when the page is reloaded.
updateEditor();
$('fileInput').addEventListener('change', () => {
  // Each selection adds to the list. Matching names and dates do not prove that two files are the same, so both stay.
  const added = [...$('fileInput').files];
  $('fileInput').value = '';
  clearError();
  if (!added.length) return;
  try {
    const files = [...selectedFiles, ...added];
    checkFiles(files);
    selectedFiles = files;
  } catch (error) { showError(`${error.message}. The new selection was not added.`); }
  updateFileMode();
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
  const options = {
    expiresIn: Number($('expiresIn').value),
    burnAfterRead: $('burnAfterRead').checked,
    password: $('enablePassword').checked ? $('passwordInput').value : null,
    short: $('enablePassword').checked && $('enableShort').checked,
  };
  const text = $('content').value;
  const markdown = $('markdown').checked;
  const files = selectedFiles;
  $('createFields').disabled = true;
  $('createView').setAttribute('aria-busy', 'true');
  $('btnText').textContent = 'Encrypting…';
  try {
    const encrypted = files.length ? await encryptFiles(files, options.password) : await encrypt(text, options.password, markdown);
    const access = await createReadToken();
    if (currentVersion !== viewVersion) return;
    $('btnText').textContent = 'Creating link…';
    // A short link has no key in it, so it exists only on request and only with a password.
    // The server stores the public salt and a hash of a password-derived proof. It releases
    // a short-link message only for a matching proof, so guessing a code gets nothing.
    const proof = options.short ? await authProof(options.password, encrypted.secret) : null;
    const shared = {
      expiresIn: options.expiresIn,
      burnAfterRead: options.burnAfterRead,
      hasPassword: encrypted.hasPassword,
      readTokenHash: access.readTokenHash,
      ...(proof ? { short: true, kdf: KDF, salt: encrypted.secret, authHash: proof.hash } : {}),
    };
    const result = files.length
      ? await uploadFiles(encrypted.ciphertext, { ...shared, iv: encrypted.iv }, fraction => {
        $('btnText').textContent = `Uploading… ${Math.round(fraction * 100)}%`;
      })
      : await api('/api/create', { ...shared, encryptedData: encrypted.encryptedData });
    if (currentVersion !== viewVersion) return;
    $('shortBox').hidden = !result.shortCode;
    $('shortUrl').value = result.shortCode ? `${location.origin}/${result.shortCode}` : '';
    $('shareUrl').value = `${location.origin}/#v3:${result.id}:${encrypted.secret}:${access.readToken}${encrypted.hasPassword ? ':pwd3' : ''}`;
    $('expiryTime').textContent = new Date(result.expiresAt).toLocaleString(undefined, {
      dateStyle: 'medium', timeStyle: 'short',
    });
    $('readingMode').textContent = options.burnAfterRead ? 'One-time retrieval' : 'Until the link expires';
    $('passphraseBox').hidden = !suggested;
    $('sharePassphrase').value = suggested;
    showSuggestion('');
    $('passwordNotice').hidden = !encrypted.hasPassword;
    $('content').value = '';
    $('passwordInput').value = '';
    $('enableShort').checked = false;
    selectedFiles = [];
    previewing = false;
    updateFileMode();
    const subject = files.length > 1 ? 'Your files are' : files.length ? 'Your file is' : 'Your message is';
    setView('resultBox', 'Ready to share.', `${subject} encrypted. The next step is yours.`);
    $('resultTitle').focus();
  } catch (error) { if (currentVersion === viewVersion) showError(error.message); }
  finally {
    forgetPassword();
    $('createFields').disabled = false;
    $('createView').setAttribute('aria-busy', 'false');
    $('btnText').textContent = 'Create private link';
  }
});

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
  const opened = currentData.file ? await decryptFiles(currentData.iv, currentData.bytes, secret, password, kdf) : null;
  // A fragment change during decryption must not reveal a previous message.
  if (link !== currentLink || pendingData !== currentData) return;
  $('copyMessageBtn').hidden = Boolean(opened);
  $('fileResult').hidden = !opened;
  openedFiles = opened ?? [];
  const several = openedFiles.length > 1;
  $('openedFiles').replaceChildren(...openedFiles.map(file =>
    fileRow(file.name, file.data.length, several && 'Download', () => download(file))));
  $('downloadLabel').textContent = several ? `Download all ${openedFiles.length} files` : 'Download file';
  if (message) $('decryptedContent').textContent = message.text;
  $('sourceBtn').hidden = !(message?.markdown && showFormatted(message.text));
  showSource($('sourceBtn').hidden);
  if (opened) $('decryptedContent').hidden = true;
  $('burnNotice').hidden = !currentData.burnAfterRead;
  $('decryptPassword').value = '';
  pendingData = null;
  link = null;
  history.replaceState(null, '', '/');
  setView('decryptView', several ? 'Files for you.' : opened ? 'A file for you.' : 'A note for you.', 'Decrypted here, in your browser.');
  $('messageTitle').focus();
}

$('openBtn').addEventListener('click', async () => {
  clearError();
  if (!link || $('openBtn').disabled) return;
  const currentLink = link;
  $('openBtn').disabled = true;
  $('openBtn').textContent = 'Opening…';
  $('openView').setAttribute('aria-busy', 'true');
  try {
    // Never retrieve ciphertext on page load: link previews must not burn a paste.
    if (currentLink.short) {
      // Short links first fetch only the public salt and derivation method. The message is released after the password proof.
      const { salt, kdf } = await api(`/api/short/${currentLink.short}`, {});
      if (link !== currentLink) return;
      pendingData = { locked: true, salt, kdf };
      history.replaceState(null, '', '/');
      setView('passwordPrompt');
      $('decryptPassword').focus();
      return;
    }
    const data = await api(`/api/read/${currentLink.id}`,
      currentLink.readToken ? { readToken: currentLink.readToken } : {});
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
    showError(`${error.message}. If this was a one-time message, ask the sender for a new link.`, true);
    $('openBtn').textContent = 'Unable to open';
  } finally { $('openView').setAttribute('aria-busy', 'false'); }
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
      const data = await api(`/api/short/${currentLink.short}`, { proof });
      if (link !== currentLink) return;
      pendingData = { ...data, kdf };
    }
    await reveal(password);
  } catch {
    if (link !== currentLink) return;
    $('passwordError').textContent = currentLink.short && pendingData?.locked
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

for (const [button, field, label, copied] of [
  ['copyBtn', 'shareUrl', 'Copy link', 'Link copied. Ready to send.'],
  ['copyShortBtn', 'shortUrl', 'Copy short link', 'Short link copied. Ready to send.'],
  ['copyPassphraseBtn', 'sharePassphrase', 'Copy passphrase', 'Passphrase copied. Send it separately from the link.'],
]) {
  let copyTimer;
  $(button).addEventListener('click', async () => {
    clearTimeout(copyTimer);
    try {
      await navigator.clipboard.writeText($(field).value);
      $(button).textContent = 'Copied';
      $('copyStatus').textContent = copied;
      copyTimer = setTimeout(() => { $(button).textContent = label; }, 2500);
    } catch {
      $(field).focus();
      $(field).select();
      $('copyStatus').textContent = 'Copy the selected text manually. Clipboard access is unavailable.';
    }
  });
}
function download(file) {
  // octet-stream makes the browser save the file instead of rendering it.
  const url = URL.createObjectURL(new Blob([file.data], { type: 'application/octet-stream' }));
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

function openFragment() {
  // /k7m2xq is a short link. Everything else needs a fragment.
  const shortCode = /^\/([2-9a-hj-km-np-z]{6})$/i.exec(location.pathname)?.[1].toLowerCase();
  if (!location.hash && !shortCode) return;
  viewVersion++;
  clearError();
  pendingData = null;
  openedFiles = [];
  $('openedFiles').replaceChildren();
  link = null;
  for (const id of ['content', 'passwordInput', 'shareUrl', 'shortUrl', 'sharePassphrase']) $(id).value = '';
  showSuggestion('');
  clearMessage();
  $('decryptPassword').value = '';
  $('passwordError').hidden = true;
  $('decryptPassword').removeAttribute('aria-invalid');
  setView('openView', 'A note for you.', 'Someone shared a private message. Open it when you’re ready.');
  try {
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
window.addEventListener('pagehide', () => {
  viewVersion++;
  forgetPassword();
  pendingData = null;
  openedFiles = [];
  $('openedFiles').replaceChildren();
  link = null;
  for (const id of ['content', 'passwordInput', 'decryptPassword', 'shareUrl', 'shortUrl', 'sharePassphrase']) $(id).value = '';
  showSuggestion('');
  clearMessage();
});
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
