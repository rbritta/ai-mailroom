'use strict';

/**
 * A mailbox in memory: for tests, the demo, or a source you feed yourself.
 * `add(mail)` puts an email in; moves and updates are recorded on the mail.
 * `receivedAt` may be any date string or a Date; it is kept in UTC.
 */
function memorySource(initial = []) {
  const mails = new Map();
  const add = (m) => {
    const t = m.receivedAt instanceof Date ? m.receivedAt.getTime() : Date.parse(m.receivedAt);
    if (!m.id || Number.isNaN(t)) throw new Error('memorySource: a mail needs an id and a receivedAt date');
    const mail = {
      to: [], preview: '', folder: 'Inbox', hasAttachments: false, body: '', attachments: [], headers: [], categories: [], read: false,
      ...m,
      receivedAt: new Date(t).toISOString(),
      from: typeof m.from === 'string' ? { address: m.from, name: '' } : (m.from || { address: '', name: '' }),
    };
    mails.set(mail.id, mail);
    return mail;
  };
  initial.forEach(add);
  const get = (id) => {
    const m = mails.get(id);
    if (!m) throw new Error(`memorySource: no mail ${id}`);
    return m;
  };
  const header = (m) => ({
    id: m.id, receivedAt: m.receivedAt, from: { ...m.from }, to: m.to, subject: m.subject, preview: m.preview,
    folder: m.folder, hasAttachments: !!(m.hasAttachments || (m.attachments && m.attachments.length)), webLink: m.webLink || null,
  });
  return {
    add,
    mails,
    calls: { list: 0, get: 0, body: 0, headers: 0, attachments: 0, move: 0, update: 0 },
    async list({ since, limit = 500 } = {}) {
      this.calls.list++;
      const from = since ? Date.parse(since) : -Infinity;
      return [...mails.values()]
        .filter((m) => Date.parse(m.receivedAt) >= from)
        .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
        .slice(0, limit)
        .map(header);
    },
    async get(id) { this.calls.get++; const m = mails.get(id); return m ? header(m) : null; },
    async body(id) { this.calls.body++; return get(id).body; },
    async headers(id) { this.calls.headers++; return get(id).headers; },
    async attachments(id) { this.calls.attachments++; return get(id).attachments; },
    async move(id, folder) { this.calls.move++; get(id).folder = folder; return id; },
    async update(id, { categories, read } = {}) {
      this.calls.update++;
      const m = get(id);
      if (categories) m.categories = [...new Set([...(m.categories || []), ...categories])];
      if (read !== undefined) m.read = !!read;
    },
  };
}

module.exports = { memorySource };
