#!/usr/bin/env bash
# gh-583: credential.json must be forward-compatible — a credential written by a
# newer build (unknown keys like `urls`) must parse under older builds, while
# malformed credentials stay rejected. Requires node on PATH and a built dist/.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROTO="${PROTO:-$ROOT/dist/node-protocol.js}"
fails=0

# Case 1 (bug): unknown forward key must not crash the schema
node --input-type=module -e "
import { nodeCredentialSchema } from 'file://$PROTO';
try {
  nodeCredentialSchema.parse({ version:1, url:'http://127.0.0.1:8741', node_id:'n',
    token:'uw_node_' + '0'.repeat(64), expires_at:'2999-01-01T00:00:00Z',
    insecure_transport:true, future_field:{x:1} });
  console.log('PASS: forward key tolerated on read');
} catch { console.log('FAIL: unrecognized forward key rejected'); process.exit(1); }
" || fails=1

# Case 2 (positive control): structurally invalid credential still rejected
node --input-type=module -e "
import { nodeCredentialSchema } from 'file://$PROTO';
try {
  nodeCredentialSchema.parse({ version:1, url:'http://127.0.0.1:8741', node_id:'n',
    token:'not-a-token', expires_at:'2999-01-01T00:00:00Z', insecure_transport:true });
  console.log('FAIL: invalid token accepted'); process.exit(1);
} catch { console.log('PASS: invalid credential rejected'); }
" || fails=1

exit $fails
