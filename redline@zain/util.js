import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

export function truncate(text, max) {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// The whole text under a segment while it's hovered, if the bar shows it
// cut off by truncate(). Placed like the dash's app-name labels: chrome on
// the stage, centred under the segment, kept on its monitor. Call sync()
// after changing the text so an open tooltip follows along.
export class FullTextTooltip {
    constructor(button, label) {
        this._button = button;
        this._label = label;
        this.text = '';
        this._tooltip = new St.Label({style_class: 'redline-tooltip', visible: false});
        Main.layoutManager.addChrome(this._tooltip);
        button.connectObject(
            'notify::hover', () => this.sync(),
            'destroy', () => this._destroy(),
            this);
    }

    sync() {
        if (!this._button.hover || !this.text || this.text === this._label.text) {
            this._tooltip.hide();
            return;
        }
        this._tooltip.text = this.text;
        placeUnder(this._button, this._tooltip);
        this._tooltip.show();
    }

    _destroy() {
        Main.layoutManager.removeChrome(this._tooltip);
        this._tooltip.destroy();
    }
}

// Centre a chrome actor under a panel button, kept on its monitor.
export function placeUnder(button, actor) {
    const [x, y] = button.get_transformed_position();
    const [width, height] = button.get_transformed_size();
    const [, tipWidth] = actor.get_preferred_width(-1);
    const monitor = Main.layoutManager.findMonitorForActor(button);
    const tipX = Math.min(
        Math.max(x + (width - tipWidth) / 2, monitor.x),
        monitor.x + monitor.width - tipWidth);
    actor.set_position(Math.floor(tipX), Math.floor(y + height));
}

export function isCancelled(e) {
    return e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

// key label (dim) + value label (bright); returns both
export function addPair(box, key) {
    const keyLabel = new St.Label({
        text: key,
        style_class: 'redline-key',
        y_align: Clutter.ActorAlign.CENTER,
    });
    box.add_child(keyLabel);
    const value = new St.Label({
        style_class: 'redline-val',
        y_align: Clutter.ActorAlign.CENTER,
    });
    box.add_child(value);
    return [keyLabel, value];
}

// UPower's bus. redline-test points it at its own session bus, where a
// fake UPower plays battery and Bluetooth states the test machine can't.
export const UPOWER_BUS = GLib.getenv('REDLINE_UPOWER_BUS') === 'session'
    ? Gio.BusType.SESSION : Gio.BusType.SYSTEM;

// Keeps a GNOME status icon hidden unless show(iconName) says otherwise,
// on top of GNOME's own visibility (remembered, so a hidden icon reappears
// when GNOME and show() both want it). Returns an undo for disable(), which
// puts back the remembered visibility, or truth() when given.
//
// GNOME's mind is only half visible from here: an icon it shows that we keep
// hidden sends nothing when GNOME later hides it (often GNOME only calls
// hide() if it's visible). So don't read state off a gated icon; watch what
// GNOME watches (see live.js).
export function gateIcon(icon, show, truth = null) {
    let wanted = icon.visible;
    // the value we last set, until its notify arrives: Clutter can deliver
    // it after apply() has returned, so a plain re-entrancy flag misses it
    let echo = null;
    const apply = () => {
        const visible = wanted && show(icon.icon_name ?? '');
        if (icon.visible === visible)
            return;
        echo = visible;
        icon.visible = visible;
    };
    const ids = [
        icon.connect('notify::visible', () => {
            if (echo !== null && icon.visible === echo) {
                echo = null;
                return;
            }
            echo = null;
            wanted = icon.visible;
            apply();
        }),
    ];
    if (icon instanceof St.Icon)
        ids.push(icon.connect('notify::icon-name', apply));
    apply();
    return () => {
        ids.forEach(id => icon.disconnect(id));
        icon.visible = truth?.() ?? wanted;
    };
}

// "Discord" → "discord", "zen-bin" → "zen"
export function appName(binary) {
    return binary.toLowerCase().replace(/[-.]bin$/, '');
}

// ALSA programs reach PipeWire through its plugin, which names them
// "PipeWire ALSA [prog]" and sets no binary
const ALSA_CLIENT = /^(?:PipeWire ALSA|ALSA plug-in)(?: \[(.+)\])?$/;
// binaries with unhelpful names
const ALIASES = [
    [/^\d+\.\d+\.\d+$/, 'claude'], // Claude Code's binary is named by its version
    [/^soloist$/, 'spotify'], // Spotify's playback daemon (Swiftify plays through it)
];

// The short name for a PipeWire stream, from pactl's properties
export function streamName(props) {
    const alsa = ALSA_CLIENT.exec(props['application.name'] ?? '');
    let name = alsa
        ? alsa[1] ?? props['application.process.binary'] ?? 'alsa'
        : props['application.process.binary'] ?? props['application.name'] ?? 'app';
    name = appName(name);
    return ALIASES.find(([re]) => re.test(name))?.[1] ?? name;
}

export async function pactl(...args) {
    const proc = Gio.Subprocess.new(['pactl', '-f', 'json', ...args],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
    const [stdout] = await proc.communicate_utf8_async(null, null);
    if (!proc.get_successful())
        throw new Error(`pactl ${args.join(' ')} failed`);
    return JSON.parse(stdout);
}

// pactl's streams ('sink-inputs', 'source-outputs'), each with its client's
// properties filled in underneath its own: an ALSA-plugin stream only carries
// the binary and pid on its client
export async function pactlStreams(kind) {
    const [streams, clients] = await Promise.all([pactl('list', kind), pactl('list', 'clients')]);
    const byIndex = new Map(clients.map(c => [String(c.index), c.properties ?? {}]));
    return streams.map(s => ({
        ...s,
        properties: {...byIndex.get(String(s.client)) ?? {}, ...s.properties ?? {}},
    }));
}
