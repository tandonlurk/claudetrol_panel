// P16: file sharing, assembled. Off unless `npm run files -- enable` was run.
import path from 'node:path';
import type { HostRequest } from '@claudetrol/shared';
import type { PeerLink } from '../peers';
import { createLocalHost } from './host';
import { createScope } from './scope';
import { createFilesService, type FilesService, type RemoteHost } from './service';

export const INBOX_NAME = 'claudetrol-inbox';

export async function startFiles(opts: { name: string; peers: PeerLink[]; log?: (m: string) => void }): Promise<{ service: FilesService; port: number; inbox: string }> {
  const scope = createScope();
  let service: FilesService | undefined;
  const local = createLocalHost({
    name: opts.name, scope, inboxDir: path.join(scope.root, INBOX_NAME),
    onChange: () => service?.touched(),
    onNearby: (r) => service?.nearbyReceive(r),
    ...(opts.log ? { log: opts.log } : {}),
    ...(process.env.CLAUDETROL_FILES_BIND ? { bindHost: process.env.CLAUDETROL_FILES_BIND } : {}),
  });
  await local.start();
  service = createFilesService(local);
  for (const peer of opts.peers) {
    service.addRemote(peerHost(peer));
    peer.on('status', () => service!.touched());
    peer.on('transfers', () => service!.touched());
    // Over a shared connection the peer asks us; the answer goes back the same way.
    peer.serveFiles(opts.name, (req: HostRequest) => service!.handleHost(req, true));
  }
  return { service, port: local.port(), inbox: local.inbox.dir };
}

function peerHost(peer: PeerLink): RemoteHost {
  return {
    name: peer.name,
    direct: true,
    device() {
      const s = peer.status();
      if (s.status !== 'online') return { status: 'offline', ...(s.error !== undefined ? { error: s.error } : {}) };
      return peer.hasFiles() ? { status: 'online' }
        : { status: 'unsupported', error: `file sharing is off on ${peer.name}: update Claudetrol there and run "npm run files -- enable"` };
    },
    call: (req) => peer.files(req) as never,
    transfers: () => peer.transfers(),
    request: (req) => peer.files(req),
  };
}
