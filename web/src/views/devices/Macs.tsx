// P20: the other Macs in this panel, and the Macs that show this one.
import type { JSX } from 'react';
import type { DeviceList, HostInfo } from '@claudetrol/shared';
import { commands } from '../../data';
import { macDetail } from '../../lib/devices';
import { multiHost, statusPhrase } from '../../lib/hosts';
import { AddMac } from './AddMac';
import { DeviceIcon, Row } from './Row';

export function Macs({ list, hosts, online }: { list: DeviceList; hosts: readonly HostInfo[]; online: boolean }): JSX.Element | null {
  const { macs, viewers = [] } = list;
  if (!macs && !multiHost(hosts)) return null;
  const here = hosts.find((h) => h.local)?.name ?? 'This Mac';
  return (
    <>
      <section aria-labelledby="dv-macs">
        <h2 id="dv-macs" className="dv-label">Macs in this panel</h2>
        <ul className="dv-list">
          <Plain name={here} detail="Claudetrol runs here" />
          {/* A server from before P20 lists its Macs, but can't change them. */}
          {!macs && hosts.filter((h) => !h.local).map((h) => (
            <Plain key={h.name} name={h.name} detail={h.status === 'online' ? 'Connected' : statusPhrase(h)} />
          ))}
          {macs?.map((m) => (
            <Row
              key={m.name} icon="computer" name={m.name} detail={macDetail(m)} dot={m.status === 'online'}
              action="Remove" question={`Remove ${m.name}? Its panes leave this panel. You can add it again later.`}
              confirm="Yes, remove" busyText="Removing…"
              act={() => commands.devices({ op: 'removeMac', name: m.name })}
            />
          ))}
        </ul>
      </section>
      {viewers.length > 0 && (
        <section aria-labelledby="dv-viewers">
          <h2 id="dv-viewers" className="dv-label">Macs that show this one</h2>
          <ul className="dv-list">
            {viewers.map((v) => (
              <Row
                key={v.id} icon="computer" name={v.name} detail={v.online ? 'Connected' : 'Not connected right now'} dot={v.online}
                action="Remove" question={`Remove ${v.name}? It can no longer see or type into this Mac’s terminals.`}
                confirm="Yes, remove" busyText="Removing…"
                act={() => commands.devices({ op: 'removeViewer', id: v.id })}
              />
            ))}
          </ul>
        </section>
      )}
      {macs && <AddMac pair={list.pair} tunnel={list.tunnel} online={online} />}
    </>
  );
}

function Plain({ name, detail }: { name: string; detail: string }): JSX.Element {
  return (
    <li className="dv-item">
      <DeviceIcon type="computer" />
      <span className="dv-name"><span>{name}</span><span className="dv-sub">{detail}</span></span>
    </li>
  );
}
