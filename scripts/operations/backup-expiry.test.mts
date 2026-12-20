import assert from 'node:assert/strict';
import test from 'node:test';
import { isolatedTarget } from './backup-expiry.mts';

const loopback = 'postgresql://insignia@127.0.0.1/insignia_recovery_1';
const socket = 'postgresql:///insignia_recovery_1?host=%2Fprivate%2Fsocket';

test('expiry replay reaches only a restored copy, by private socket or plain loopback', () => {
  assert.deepEqual(isolatedTarget({ DATABASE_URL: loopback }), { href: loopback, socket: null });
  // backup.mts passes the port of its own socket on.
  assert.equal(isolatedTarget({ DATABASE_URL: socket, PGPORT: '5433' }).socket, '/private/socket');
  for (const environment of [
    {},
    { DATABASE_URL: 'postgresql://insignia@127.0.0.1/insignia' },
    { DATABASE_URL: 'postgresql://insignia@127.0.0.1:5433/insignia_recovery_1' },
    { DATABASE_URL: 'postgresql://insignia@localhost/insignia_recovery_1' },
    { DATABASE_URL: 'postgresql://insignia@db.example/insignia_recovery_1' },
    { DATABASE_URL: `${loopback}?host=db.example` },
    { DATABASE_URL: `${loopback}?port=5433` },
    { DATABASE_URL: `${socket},db.example` },
    ...['PGPORT', 'PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS'].map((name) => ({
      DATABASE_URL: loopback,
      [name]: '1',
    })),
  ])
    assert.throws(() => isolatedTarget(environment), /Explicit isolated target required/);
});
