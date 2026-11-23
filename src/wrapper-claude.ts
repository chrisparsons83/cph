#!/usr/bin/env node
import { runMain } from './main.js';
import { runWrapper } from './wrapper.js';

runMain(() => runWrapper({ harness: 'claude-code' }));
