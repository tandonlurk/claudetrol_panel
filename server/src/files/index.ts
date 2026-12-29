// P16: file sharing, assembled. Off unless `npm run files -- enable` was run.
import path from 'node:path';
import type { HostRequest } from '@claudetrol/shared';
import type { PeerLink } from '../peers';
import { createLocalHost } from './host';
import { createScope } from './scope';
import { createFilesService, type FilesService, type RemoteHost } from './service';

export const INBOX_NAME = 'claudetrol-inbox';

export interface Files {
  service: FilesService;
  port: number;
  inbox: string;
  /** Before the link starts, or later: files from and to that Mac (P20). Replaces one of that name. */
  addPeer(peer: PeerLink): void;
  removePeer(name: string): void;
}

export async function startFiles(opts: { name: string; peers: PeerLink[]; log?: (m: string) => void }): Promise<Files> {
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
  const running = service = createFilesService(local);
  const peers = new Map<string, { peer: PeerLink; host: RemoteHost }>();
  const touched = (): void => running.touched();

  function removePeer(name: string): void {
    const p = peers.get(name);
    if (!p) return;
    peers.delete(name);
    p.peer.off('status', touched);
    p.peer.off('transfers', touched);
    running.removeRemote(p.host);
  }
  function addPeer(peer: PeerLink): void {
    removePeer(peer.name);
    const host = peerHost(peer);
    peers.set(peer.name, { peer, host });
    running.addRemote(host);
    peer.on('status', touched);
    peer.on('transfers', touched);
    // Over a shared connection the peer asks us; the answer goes back the same way.
    peer.serveFiles(opts.name, (req: HostRequest) => running.handleHost(req, true));
  }
  for (const peer of opts.peers) addPeer(peer);
  return { service, port: local.port(), inbox: local.inbox.dir, addPeer, removePeer };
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
