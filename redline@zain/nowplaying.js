//  artist – title — whatever MPRIS player is playing (Spotify, a browser
// tab, mpv...), else the first paused one; hidden when there's none. The
// artist only shows with a short title (<= ARTIST_TITLE_CHARS) and when it
// all fits (chars and pixels); else just the title, cut with … if that's
// still too long.
// Hover for a card with art, title, artist, album, a progress bar and the
// time (1:30 … 6:07).
// Click to play/pause, scroll to skip, Shift+scroll for that player's own
// volume (its app's streams, with GNOME's OSD), middle-click to jump to the
// player's window. Same source as cmatrix-saver's bar.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {getMixerControl} from 'resource:///org/gnome/shell/ui/status/volume.js';

import {isCancelled, placeUnder, truncate} from './util.js';
import {nudgeVolume, playerStreams} from './mixer.js';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const MAX_CHARS = 40;
const ARTIST_TITLE_CHARS = 20;
const ICON = ''; // nf-fa-music
const ART_SIZE = 64;
const VOLUME_STEP = 0.05;
// reuse a player's streams for a burst of scrolling, not a pactl run a notch
const STREAMS_TTL_MS = 3000;
// players whose audio comes from another app's binary (see util.js ALIASES)
const PLAYER_APPS = {swiftify: 'spotify'};
const TEXT_WIDTH = 230; // the card's text column; the title wraps at this
const CARD_TITLE_CHARS = 120; // about 5 wrapped lines, so a runaway title can't fill the screen

Gio._promisify(Gio.DBusConnection.prototype, 'call');

// an app's own systemd scope: GNOME launches apps into app-gnome-<id>-N,
// flatpak into app-flatpak-<id>-N (with its D-Bus proxy, which is what owns
// a sandboxed player's bus name). Not terminal tabs' scopes, so a player
// started in a terminal doesn't pick up the terminal.
const APP_SCOPE = /\/app-(gnome|flatpak)-[^/]+\.scope$/;

// The player's window: the one owned by the process behind its bus name
// (or a parent, for players that talk MPRIS from a helper process), else
// one in the same app scope (flatpaks). With several, the one whose title
// names the track (a browser's playing tab), else the most recently used.
function playerWindow(pid, title) {
    const windows = global.get_window_actors().map(a => a.meta_window)
        .filter(w => !w.skip_taskbar);
    const pick = own => own.find(w => title && w.get_title()?.includes(title)) ??
        own.sort((a, b) => b.get_user_time() - a.get_user_time())[0];
    const scope = cgroupOf(pid);
    for (let i = 0; pid > 1 && i < 4; i++) {
        const own = windows.filter(w => w.get_pid() === pid);
        if (own.length)
            return pick(own);
        pid = parentPid(pid);
    }
    if (!APP_SCOPE.test(scope))
        return null;
    const own = windows.filter(w => cgroupOf(w.get_pid()) === scope);
    return own.length ? pick(own) : null;
}

function cgroupOf(pid) {
    try {
        const [, bytes] = GLib.file_get_contents(`/proc/${pid}/cgroup`);
        return new TextDecoder().decode(bytes).match(/^0::(.*)$/m)?.[1] ?? '';
    } catch {
        return '';
    }
}

function parentPid(pid) {
    try {
        const [, bytes] = GLib.file_get_contents(`/proc/${pid}/stat`);
        // "pid (comm) state ppid ...": comm can hold spaces and parens
        const stat = new TextDecoder().decode(bytes);
        return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) || 0;
    } catch {
        return 0;
    }
}

// microseconds → "6:07", or "1:02:07" from an hour
function clock(us) {
    const s = Math.max(Math.floor(us / 1e6), 0);
    const ss = `${s % 60}`.padStart(2, '0');
    const m = Math.floor(s / 60);
    return m >= 60 ? `${Math.floor(m / 60)}:${`${m % 60}`.padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// The hover card: art | title / artist / album, progress bar underneath,
// elapsed and length under its two ends.
// Position isn't announced by MPRIS signals, so it's polled once a second
// while the card is up.
// The process behind a bus name (for a flatpak, its D-Bus proxy's), or 0
async function busPid(name) {
    try {
        const [pid] = (await Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus',
            'org.freedesktop.DBus', 'GetConnectionUnixProcessID',
            new GLib.Variant('(s)', [name]), new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE, 1000, null)).deepUnpack();
        return pid;
    } catch {
        return 0;
    }
}

// The player's DesktopEntry ("librewolf", "com.spotify.Client"), or ''
async function desktopEntry(name) {
    try {
        const [value] = (await Gio.DBus.session.call(name, MPRIS_PATH,
            'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2', 'DesktopEntry']),
            new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, 1000, null)).deepUnpack();
        return value.unpack();
    } catch {
        return '';
    }
}

class TrackCard {
    constructor(button) {
        this._button = button;
        this._proxy = null;
        this._length = 0;
        this._timer = 0;
        this._artUrl = null;

        this.actor = new St.BoxLayout({
            style_class: 'redline-np-card', vertical: true, visible: false,
        });
        const row = new St.BoxLayout({style_class: 'redline-np-card-row'});
        this._art = new St.Icon({style_class: 'redline-np-art', icon_size: ART_SIZE});
        this._noArt = new St.Label({
            text: ICON, style_class: 'redline-np-noart',
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
        });
        this._artBox = new St.Bin({
            style_class: 'redline-np-artbox', width: ART_SIZE, height: ART_SIZE,
            y_align: Clutter.ActorAlign.START,
        });
        const text = new St.BoxLayout({
            vertical: true, width: TEXT_WIDTH,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._title = new St.Label({style_class: 'redline-np-title'});
        this._artist = new St.Label({style_class: 'redline-np-artist'});
        this._album = new St.Label({style_class: 'redline-np-album'});
        // long titles wrap in the card rather than getting cut again
        this._title.clutter_text.line_wrap = true;
        this._title.width = TEXT_WIDTH;
        this._title.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        [this._title, this._artist, this._album].forEach(l => text.add_child(l));
        row.add_child(this._artBox);
        row.add_child(text);
        this._trough = new St.Widget({
            style_class: 'redline-np-trough', x_expand: true,
            layout_manager: new Clutter.BinLayout(),
        });
        this._fill = new St.Widget({
            style_class: 'redline-np-fill', x_expand: true, y_expand: true,
            pivot_point: new Graphene.Point({x: 0, y: 0}), scale_x: 0,
        });
        this._trough.add_child(this._fill);
        this._times = new St.BoxLayout({style_class: 'redline-np-times'});
        this._elapsed = new St.Label({style_class: 'redline-np-elapsed', x_expand: true});
        this._total = new St.Label({style_class: 'redline-np-total'});
        this._times.add_child(this._elapsed);
        this._times.add_child(this._total);
        const progress = new St.BoxLayout({style_class: 'redline-np-progress', vertical: true});
        progress.add_child(this._trough);
        progress.add_child(this._times);
        this.actor.add_child(row);
        this.actor.add_child(progress);
        Main.layoutManager.addChrome(this.actor, {affectsInputRegion: false});

        button.connectObject(
            'notify::hover', () => this.sync(),
            'destroy', () => this._destroy(),
            this);
    }

    set(proxy, playing, metadata) {
        const str = key => metadata[key]?.unpack() ?? '';
        this._proxy = proxy;
        this._title.text = truncate(`${str('xesam:title')}`, CARD_TITLE_CHARS);
        // the boxes measure a wrapped label as one line; pin its real height
        // (measured in the card's bold font: unstyled it comes out a line short)
        this._title.height = -1;
        this._title.ensure_style();
        this._title.height = this._title.get_preferred_height(TEXT_WIDTH)[1];
        const artist = metadata['xesam:artist']?.deepUnpack() ?? [];
        this._artist.text = Array.isArray(artist) ? artist.join(', ') : `${artist}`;
        this._artist.visible = !!this._artist.text;
        this._album.text = str('xesam:album');
        this._album.visible = !!this._album.text;
        this._length = Number(metadata['mpris:length']?.unpack() ?? 0);
        const art = str('mpris:artUrl');
        if (art !== this._artUrl) {
            this._artUrl = art;
            // https art (Spotify) loads through gvfs, like GNOME's own media widget
            this._art.gicon = art ? new Gio.FileIcon({file: Gio.File.new_for_uri(art)}) : null;
            this._artBox.set_child(art ? this._art : this._noArt);
        }
        if (playing)
            this.actor.remove_style_class_name('paused');
        else
            this.actor.add_style_class_name('paused');
        this.sync();
    }

    clear() {
        this._proxy = null;
        this.sync();
    }

    sync() {
        if (!this._button.hover || !this._proxy || !this._button.visible) {
            this.actor.hide();
            this._stopTimer();
            return;
        }
        placeUnder(this._button, this.actor);
        this.actor.show();
        this._poll();
        this._timer ||= GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this._poll();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _poll() {
        const proxy = this._proxy;
        this._trough.visible = this._times.visible = this._length > 0;
        if (!proxy || this._length <= 0)
            return;
        this._total.text = clock(this._length);
        proxy.get_connection().call(proxy.get_name(), MPRIS_PATH,
            'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [PLAYER_IFACE, 'Position']),
            new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, 1000, null,
            (conn, res) => {
                let position;
                try {
                    position = Number(conn.call_finish(res).deepUnpack()[0].unpack());
                } catch {
                    return; // player doesn't report position: leave the bar
                }
                if (proxy === this._proxy && this._length > 0) {
                    this._fill.scale_x = Math.min(Math.max(position / this._length, 0), 1);
                    this._elapsed.text = clock(position);
                }
            });
    }

    _stopTimer() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
    }

    _destroy() {
        this._stopTimer();
        this._proxy = null;
        Main.layoutManager.removeChrome(this.actor);
        this.actor.destroy();
    }
}

export const NowPlaying = GObject.registerClass(
class NowPlaying extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'now playing', true);
        this.add_style_class_name('redline-nowplaying');
        const box = new St.BoxLayout();
        this._icon = new St.Label({
            text: ICON,
            style_class: 'redline-np-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._label = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        // under MAX_CHARS can still be too wide for the room the panel has
        // (St ellipsizes it); drop the artist then too, once it's laid out
        this._short = '';
        this._label.connect('notify::allocation', () => {
            if (!this._short || this._label.text === this._short ||
                !this._label.clutter_text.get_layout().is_ellipsized())
                return;
            this._fitIdle ||= GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._fitIdle = 0;
                this._label.text = this._short;
                return GLib.SOURCE_REMOVE;
            });
        });
        box.add_child(this._icon);
        box.add_child(this._label);
        this.add_child(box);
        this._card = new TrackCard(this);

        this._players = new Map(); // bus name → Gio.DBusProxy
        this._wanted = new Set(); // bus names currently on the bus
        this._scrollDelta = 0;
        this._cancellable = new Gio.Cancellable();

        const bus = Gio.DBus.session;
        this._nameWatch = bus.signal_subscribe('org.freedesktop.DBus',
            'org.freedesktop.DBus', 'NameOwnerChanged', '/org/freedesktop/DBus',
            null, Gio.DBusSignalFlags.NONE, (...args) => {
                const [name, , newOwner] = args[5].deepUnpack();
                if (!name.startsWith(MPRIS_PREFIX))
                    return;
                if (newOwner)
                    this._add(name);
                else
                    this._remove(name);
            });
        bus.call('org.freedesktop.DBus', '/org/freedesktop/DBus',
            'org.freedesktop.DBus', 'ListNames', null,
            new GLib.VariantType('(as)'), Gio.DBusCallFlags.NONE, -1,
            this._cancellable, (conn, res) => {
                try {
                    const [names] = conn.call_finish(res).deepUnpack();
                    names.filter(n => n.startsWith(MPRIS_PREFIX))
                        .forEach(n => this._add(n));
                } catch (e) {
                    if (!isCancelled(e))
                        logError(e, 'redline: listing MPRIS players');
                }
            });

        this.connect('button-press-event', (_actor, event) => {
            switch (event.get_button()) {
            case Clutter.BUTTON_PRIMARY:
                this._call('PlayPause');
                return Clutter.EVENT_STOP;
            case Clutter.BUTTON_MIDDLE: {
                const proxy = this._current()?.proxy;
                if (proxy)
                    this._raise(proxy.get_name()).catch(e => logError(e, 'redline: raising player'));
                return Clutter.EVENT_STOP;
            }
            default:
                return Clutter.EVENT_PROPAGATE;
            }
        });
        this.connect('scroll-event', (_actor, event) => this._onScroll(event));
        this.connect('destroy', () => {
            this._destroyed = true;
            this._cancellable.cancel();
            if (this._fitIdle)
                GLib.source_remove(this._fitIdle);
            bus.signal_unsubscribe(this._nameWatch);
            this._players.clear();
        });

        this._update();
    }

    _add(name) {
        if (this._wanted.has(name))
            return;
        this._wanted.add(name);
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START, null, name, MPRIS_PATH,
            PLAYER_IFACE, this._cancellable, (_source, res) => {
                let proxy;
                try {
                    proxy = Gio.DBusProxy.new_for_bus_finish(res);
                } catch (e) {
                    if (!isCancelled(e))
                        logError(e, `redline: MPRIS proxy for ${name}`);
                    return;
                }
                if (!this._wanted.has(name)) // left while we were connecting
                    return;
                this._players.set(name, proxy);
                proxy.connectObject('g-properties-changed', () => this._update(), this);
                this._update();
            });
    }

    _remove(name) {
        this._wanted.delete(name);
        this._players.get(name)?.disconnectObject(this);
        this._players.delete(name);
        this._update();
    }

    _current() {
        let paused = null;
        for (const proxy of this._players.values()) {
            const status = proxy.get_cached_property('PlaybackStatus')?.unpack();
            if (status === 'Playing')
                return {proxy, playing: true};
            if (status === 'Paused')
                paused ??= {proxy, playing: false};
        }
        return paused;
    }

    _update() {
        const current = this._current();
        const metadata = current?.proxy.get_cached_property('Metadata')?.deepUnpack() ?? {};
        const title = metadata['xesam:title']?.unpack() ?? '';
        if (!current || !title) {
            this.hide();
            this._card.clear();
            return;
        }
        const artist = (metadata['xesam:artist']?.deepUnpack() ?? []).join(', ');
        const text = artist ? `${artist} – ${title}` : title;
        this._short = truncate(title, MAX_CHARS);
        const full = text.length <= MAX_CHARS && title.length <= ARTIST_TITLE_CHARS
            ? text : this._short;
        // re-set only on a real change, so a fit-shortened label stays short
        if (full !== this._full) {
            this._full = full;
            this._label.text = full;
        }
        if (current.playing)
            this.remove_style_class_name('paused');
        else
            this.add_style_class_name('paused');
        this.show();
        this._card.set(current.proxy, current.playing, metadata);
    }

    // Focus the player's window; MPRIS Raise only as a fallback, since
    // browsers (the usual player) don't implement it. Returns which it did.
    async _raise(name) {
        const bus = Gio.DBus.session;
        const pid = await busPid(name);
        const title = this._players.get(name)?.get_cached_property('Metadata')
            ?.deepUnpack()['xesam:title']?.unpack() ?? '';
        const window = playerWindow(pid, title);
        if (window) {
            Main.activateWindow(window);
            return 'window';
        }
        bus.call(name, MPRIS_PATH, 'org.mpris.MediaPlayer2', 'Raise', null, null,
            Gio.DBusCallFlags.NONE, -1, null, null);
        return 'raise';
    }

    async _nudgeVolume(up) {
        const name = this._current()?.proxy.get_name();
        if (!name)
            return;
        const live = new Set(getMixerControl().get_sink_inputs());
        let cache = this._volumeStreams;
        if (cache?.bus !== name || GLib.get_monotonic_time() - cache.at > STREAMS_TTL_MS * 1000 ||
            !cache.streams.every(s => live.has(s))) {
            const [pid, entry] = await Promise.all([busPid(name), desktopEntry(name)]);
            const names = [name.slice(MPRIS_PREFIX.length).split('.')[0], entry,
                entry.split('.').at(-1)].map(s => s.toLowerCase()).filter(Boolean);
            names.push(...names.map(s => PLAYER_APPS[s]).filter(Boolean));
            cache = {bus: name, ...await playerStreams(pid, names)};
            this._volumeStreams = cache;
        }
        cache.at = GLib.get_monotonic_time();
        if (this._destroyed || !cache.streams.length)
            return;
        const level = nudgeVolume(cache.streams, up ? VOLUME_STEP : -VOLUME_STEP);
        const icon = level === 0 ? 'audio-volume-muted-symbolic'
            : `audio-volume-${level < 0.34 ? 'low' : level < 0.67 ? 'medium' : 'high'}-symbolic`;
        Main.osdWindowManager.show(-1, Gio.ThemedIcon.new(icon),
            `${cache.name ? `${cache.name} ` : ''}${Math.round(level * 100)}%`, level, 1);
    }

    _call(method) {
        this._current()?.proxy.call(method, null, Gio.DBusCallFlags.NONE, -1, null, null);
    }

    _onScroll(event) {
        const shift = (event.get_state() & Clutter.ModifierType.SHIFT_MASK) !== 0;
        // scroll skips; Shift+scroll is volume (up is louder)
        const act = forward => shift
            ? this._nudgeVolume(!forward).catch(e => logError(e, 'redline: player volume'))
            : this._call(forward ? 'Next' : 'Previous');
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP:
            act(false);
            return Clutter.EVENT_STOP;
        case Clutter.ScrollDirection.DOWN:
            act(true);
            return Clutter.EVENT_STOP;
        case Clutter.ScrollDirection.SMOOTH: {
            // touchpads: one skip per full notch's worth of scrolling
            const [, dy] = event.get_scroll_delta();
            this._scrollDelta += dy;
            if (Math.abs(this._scrollDelta) >= 1) {
                act(this._scrollDelta > 0);
                this._scrollDelta = 0;
            }
            return Clutter.EVENT_STOP;
        }
        default:
            return Clutter.EVENT_PROPAGATE;
        }
    }
});
