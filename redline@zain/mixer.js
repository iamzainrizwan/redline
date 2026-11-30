// Per-app volume in quick settings: one slider per app that has a playback
// stream open (librewolf, spotify, discord, ...), right under GNOME's output
// slider. Each is named by its process binary (from pactl, like the mic tag
// in live.js) instead of an icon; clicking the name mutes that app. An app
// with several streams (a browser with two tabs playing) gets one slider
// that moves them all. Sliders come and go with the streams.
//
// The volumes are the streams' own, so WirePlumber remembers them per app
// like it does for pavucontrol.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {QuickSlider} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {getMixerControl} from 'resource:///org/gnome/shell/ui/status/volume.js';

import {appName, pactl} from './util.js';

// apps that only open a stream to draw a meter or play feedback
const SKIP_APPS = ['org.gnome.VolumeControl', 'org.PulseAudio.pavucontrol',
    'pavucontrol', 'gnome-control-center', 'org.gnome.Shell'];
const N_COLUMNS = 2; // quick settings' grid width (panel.js)

const AppSlider = GObject.registerClass(
class AppSlider extends QuickSlider {
    _init(control, name) {
        super._init({icon_reactive: true});
        this.add_style_class_name('redline-app-slider');
        // no device menu, but keep its arrow's room (invisible) so the slider
        // ends line up with GNOME's output slider above
        this.menuEnabled = true;
        this._menuButton.opacity = 0;
        this._menuButton.reactive = false;
        this._menuButton.can_focus = false;
        this._control = control;
        this._streams = [];

        this._name = new St.Label({
            text: name,
            style_class: 'redline-app-name',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._iconButton.child = this._name;
        this.iconLabel = `mute ${name}`;
        this.slider.maximum_value = 1;

        this._sliderChangedId = this.slider.connect('notify::value',
            () => this._sliderChanged());
        this.connect('icon-clicked', () => this._toggleMute());
        this.connect('destroy', () => {
            this._streams.forEach(s => s.disconnectObject(this));
            this.menu.destroy();
        });
    }

    set streams(streams) {
        this._streams.forEach(s => s.disconnectObject(this));
        this._streams = streams;
        streams.forEach(s => s.connectObject(
            'notify::volume', () => this._sync(),
            'notify::is-muted', () => this._sync(),
            this));
        this._sync();
    }

    get _muted() {
        return this._streams.every(s => s.is_muted);
    }

    _sync() {
        const [first] = this._streams;
        if (!first)
            return;
        const value = this._muted ? 0 : first.volume / this._control.get_vol_max_norm();
        this.slider.block_signal_handler(this._sliderChangedId);
        this.slider.value = Math.min(value, 1);
        this.slider.unblock_signal_handler(this._sliderChangedId);
        if (this._muted)
            this._name.add_style_pseudo_class('muted');
        else
            this._name.remove_style_pseudo_class('muted');
    }

    // GNOME's StreamSlider rule: dragged to the bottom means muted
    _sliderChanged() {
        const volume = this.slider.value * this._control.get_vol_max_norm();
        for (const s of this._streams) {
            if (volume < 1) {
                s.volume = 0;
                if (!s.is_muted)
                    s.change_is_muted(true);
            } else {
                s.volume = volume;
                if (s.is_muted)
                    s.change_is_muted(false);
            }
            s.push_volume();
        }
    }

    _toggleMute() {
        const mute = !this._muted;
        for (const s of this._streams) {
            // unmuting a stream left at 0 would stay silent: bring it back
            if (!mute && s.volume === 0) {
                s.volume = 0.5 * this._control.get_vol_max_norm();
                s.push_volume();
            }
            s.change_is_muted(mute);
        }
    }
});

export class AppMixer {
    constructor(qs) {
        this._menu = qs.menu;
        // the mic slider follows the output one; ours go between them
        this._anchor = qs._volumeInput.quickSettingsItems[0];
        this._sliders = new Map();
        this._control = getMixerControl();
        this._control.connectObject(
            'stream-added', () => this._queue(),
            'stream-removed', () => this._queue(),
            'state-changed', () => this._queue(),
            this);
        this._queue();
    }

    destroy() {
        this._destroyed = true;
        this._control.disconnectObject(this);
        if (this._idle)
            GLib.source_remove(this._idle);
        this._sliders.forEach(s => s.destroy());
        this._sliders.clear();
    }

    // a burst of stream signals → one check
    _queue() {
        this._idle ||= GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._idle = 0;
            this._check();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _check() {
        const streams = this._control.get_sink_inputs()
            .filter(s => !s.is_event_stream && !SKIP_APPS.includes(s.get_application_id()));
        // pactl knows the binary ("Chromium" → discord); Gvc only the app name
        let binaries = new Map();
        try {
            binaries = new Map((await pactl('list', 'sink-inputs')).map(i => [i.index,
                i.properties?.['application.process.binary'] ?? i.properties?.['application.name']]));
        } catch (e) {}
        if (this._destroyed)
            return;

        const groups = new Map();
        for (const s of streams) {
            const name = appName(binaries.get(s.get_index()) ?? s.get_name() ?? 'app');
            if (!SKIP_APPS.includes(name))
                groups.set(name, [...groups.get(name) ?? [], s]);
        }

        for (const [name, slider] of this._sliders) {
            if (!groups.has(name)) {
                slider.destroy();
                this._sliders.delete(name);
            }
        }
        const grid = this._anchor.get_parent();
        for (const name of [...groups.keys()].sort()) {
            let slider = this._sliders.get(name);
            if (!slider) {
                slider = new AppSlider(this._control, name);
                this._menu.insertItemBefore(slider, this._anchor, N_COLUMNS);
                this._sliders.set(name, slider);
            }
            slider.streams = groups.get(name);
            // sorted: each lands last, just above the mic slider
            grid.set_child_below_sibling(slider, this._anchor);
        }
    }
}
