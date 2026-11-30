// Keyboard backlight slider in quick settings, under GNOME's screen
// brightness one. GNOME's own keyboard backlight toggle goes through UPower,
// which doesn't see a Razer Blade's keyboard: that's the razerkbd driver
// (openrazer), whose matrix_brightness file (0..255, group plugdev) asks the
// keyboard itself, so it stays right after Fn-key changes, unlike the
// openrazer daemon's cached value. Read on every menu open; click the icon
// to turn it off or back to where it was. No keyboard, no slider.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';

import {QuickSlider} from 'resource:///org/gnome/shell/ui/quickSettings.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'append_to_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_bytes_async');
Gio._promisify(Gio.OutputStream.prototype, 'close_async');

const MAX = 255;
const DRIVER = '/sys/bus/hid/drivers/razerkbd';
const N_COLUMNS = 2; // quick settings' grid width (panel.js)

// the razerkbd device that has a brightness file; REDLINE_KBDLIGHT overrides
function findBrightnessFile() {
    const forced = GLib.getenv('REDLINE_KBDLIGHT');
    if (forced)
        return Gio.File.new_for_path(forced);
    try {
        const dir = Gio.File.new_for_path(DRIVER);
        const children = dir.enumerate_children('standard::name', 0, null);
        for (let info; (info = children.next_file(null));) {
            const file = dir.get_child(info.get_name()).get_child('matrix_brightness');
            if (file.query_exists(null))
                return file;
        }
    } catch (e) {}
    return null;
}

const KbdSlider = GObject.registerClass(
class KbdSlider extends QuickSlider {
    _init(file) {
        super._init({iconName: 'keyboard-brightness-symbolic', icon_reactive: true});
        this._file = file;
        this._last = MAX / 2; // where a click on the icon turns it back on to
        this.iconLabel = 'keyboard backlight';
        this.slider.accessible_name = 'keyboard backlight';

        this._sliderChangedId = this.slider.connect('notify::value',
            () => this._write(Math.round(this.slider.value * MAX)));
        this.connect('icon-clicked', () => {
            const level = this.slider.value > 0 ? 0 : this._last;
            this._show(level);
            this._write(level);
        });
        this.connect('destroy', () => (this._destroyed = true));
    }

    async read() {
        try {
            const [bytes] = await this._file.load_contents_async(null);
            const level = Number(new TextDecoder().decode(bytes).trim());
            if (this._destroyed || !Number.isFinite(level))
                return;
            this.visible = true;
            this._show(level);
        } catch (e) {
            // gone (unplugged, driver reloaded): hide until it reads again
            if (!this._destroyed)
                this.visible = false;
        }
    }

    _show(level) {
        if (level > 0)
            this._last = level;
        this.slider.block_signal_handler(this._sliderChangedId);
        this.slider.value = level / MAX;
        this.slider.unblock_signal_handler(this._sliderChangedId);
    }

    // each write is a USB request: a drag sends only the latest level once
    // the one before it is done
    async _write(level) {
        if (level > 0)
            this._last = level;
        this._want = level;
        if (this._writing)
            return;
        this._writing = true;
        while (this._want !== undefined && !this._destroyed) {
            const value = this._want;
            this._want = undefined;
            try {
                // sysfs: write in place (replace_contents would rename a temp file)
                const stream = await this._file.append_to_async(0, GLib.PRIORITY_DEFAULT, null);
                await stream.write_bytes_async(new GLib.Bytes(`${value}\n`),
                    GLib.PRIORITY_DEFAULT, null);
                await stream.close_async(GLib.PRIORITY_DEFAULT, null);
            } catch (e) {
                console.warn(`redline: keyboard backlight: ${e.message}`);
            }
        }
        this._writing = false;
    }
});

export class KbdLight {
    constructor(qs) {
        const file = findBrightnessFile();
        if (!file)
            return;
        this._slider = new KbdSlider(file);
        this._slider.visible = false; // until the first read works
        const anchor = qs._brightness.quickSettingsItems[0];
        qs.menu.insertItemBefore(this._slider, anchor, N_COLUMNS);
        anchor.get_parent().set_child_above_sibling(this._slider, anchor);
        this._slider.read();
        qs.menu.connectObject('open-state-changed', (_menu, open) => {
            if (open)
                this._slider.read();
        }, this);
        this._menu = qs.menu;
    }

    destroy() {
        this._menu?.disconnectObject(this);
        this._slider?.destroy();
        this._slider = null;
    }
}
