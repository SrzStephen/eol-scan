import { createConnection, ProposedFeatures } from 'vscode-languageserver/node';
import { loadCatalog } from '@eol-scan/core';
import { startServer } from './server.js';

// Transport comes from argv (--stdio); createConnection reads it.
startServer(createConnection(ProposedFeatures.all), { loadCatalog, now: () => new Date(), env: process.env });
