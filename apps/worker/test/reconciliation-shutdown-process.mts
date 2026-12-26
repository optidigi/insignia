import '../dist/main.js';

process.once('SIGTERM', () => process.send?.('SIGTERM received'));
process.send?.('ready');
