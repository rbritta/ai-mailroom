'use strict';

const { createMailroom } = require('./mailroom');
const { matches, checkRule } = require('./match');
const { aiTriage, answerSchema, maskText } = require('./triage');
const { openStore } = require('./store');
const { graphSource } = require('./sources/graph');
const { gmailSource } = require('./sources/gmail');
const { memorySource } = require('./sources/memory');

module.exports = { createMailroom, matches, checkRule, aiTriage, answerSchema, maskText, openStore, graphSource, gmailSource, memorySource };
