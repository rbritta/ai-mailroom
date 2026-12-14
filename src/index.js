'use strict';

const { createMailroom } = require('./mailroom');
const { matches, checkRule } = require('./match');
const { aiTriage, answerSchema, maskText } = require('./triage');
const { openStore } = require('./store');
const { graphSource } = require('./sources/graph');
const { gmailSource } = require('./sources/gmail');
const { imapSource } = require('./sources/imap');
const { memorySource } = require('./sources/memory');
const { gmailLogin, outlookLogin, saveToken, tokenFile } = require('./login');

module.exports = { createMailroom, matches, checkRule, aiTriage, answerSchema, maskText, openStore, graphSource, gmailSource, imapSource, memorySource,
  gmailLogin, outlookLogin, saveToken, tokenFile };
