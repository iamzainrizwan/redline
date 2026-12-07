// One screen brightness slider in quick settings instead of two. The panel's
// backlight bottoms out around 5%, so Soft Brightness Plus adds a second
// slider that dims further with an overlay. This folds both into GNOME's own
// slider: the top of its range is the backlight (0..100%), and the bottom
// FLOOR of it, with the backlight at its minimum, is the overlay (dimmest at
// the extension's min-brightness). Soft Brightness Plus stays in its default
// mode (use-backlight off) and draws the overlay; its own slider is hidden.
// Brightness keys still drive the backlight: raising it above the minimum
// lifts the overlay, so the keys never leave the screen dimmed under it.
// Without Soft Brightness Plus, GNOME's slider is left alone.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const UUID = 'soft-brightness-plus@joelkitching.com';
const SCHEMA = 'org.gnome.shell.extensions.soft-brightness-plus';
const FLOOR = 0.2; // share of the slider given to the overlay

// slider value (0..1) → backlight percent and overlay level (min..1)
export function split(value, min) {
    if (value >= FLOOR)
        return {backlight: Math.round((value - FLOOR) / (1 - FLOOR) * 100), overlay: 1};
    return {backlight: 0, overlay: min + (1 - min) * value / FLOOR};
}

// the reverse: where the slider sits for a backlight percent and overlay level
export function join(backlight, overlay, min) {
    if (backlight > 0 || overlay >= 1)
        return FLOOR + backlight / 100 * (1 - FLOOR);
    return FLOOR * Math.max(0, overlay - min) / (1 - min);
}

// read from disk, not the extension manager: redline may enable before it
function softSettings() {
    if (!global.settings.get_strv('enabled-extensions').includes(UUID))
        return null;
    try {
        const source = Gio.SettingsSchemaSource.new_from_directory(
            GLib.build_filenamev([GLib.get_user_data_dir(), 'gnome-shell', 'extensions', UUID, 'schemas']),
            Gio.SettingsSchemaSource.get_default(), false);
        const schema = source.lookup(SCHEMA, false);
        return schema ? new Gio.Settings({settings_schema: schema}) : null;
    } catch (e) {
        return null;
    }
}

export class MergedBrightness {
    constructor(qs) {
        this._settings = softSettings();
        this._item = qs._brightness?.quickSettingsItems[0];
        if (!this._settings || !this._item)
            return;
        const item = this._item;
        this._grid = item.get_parent();

        // take over the slider: GNOME's handler off, ours on under the same
        // id, so its _changeSlider still blocks ours while it syncs
        this._gnomeHandler = item._sliderChangedId;
        item.slider.disconnect(this._gnomeHandler);
        item._sliderChangedId = item.slider.connect('notify::value', () => this._changed());
        item._sync = () => this._sync();
        this._settings.connectObject(
            'changed::current-brightness', () => this._sync(),
            'changed::min-brightness', () => this._sync(),
            this);

        // Soft Brightness Plus adds its slider a moment after quick settings
        // exist, and again on each of its own enable
        this._grid.connectObject('child-added', (_grid, child) => this._hideOverlaySlider(child), this);
        this._grid.get_children().forEach(child => this._hideOverlaySlider(child));
        this._sync();
    }

    get _min() {
        return this._settings.get_double('min-brightness');
    }

    _hideOverlaySlider(child) {
        if (child === this._item || child.slider?.accessible_name !== 'Overlay Brightness')
            return;
        this._overlaySlider?.disconnectObject(this);
        this._overlaySlider = child;
        child.hide();
        // it re-shows itself when its use-backlight setting changes
        child.connectObject('notify::visible', () => child.visible && child.hide(), this);
    }

    _changed() {
        const {backlight, overlay} = split(this._item.slider.value, this._min);
        const proxy = this._item._proxy;
        if (proxy.Brightness !== backlight)
            proxy.Brightness = backlight;
        if (Math.abs(this._settings.get_double('current-brightness') - overlay) > 0.001)
            this._settings.set_double('current-brightness', overlay);
    }

    _sync() {
        const item = this._item;
        const backlight = item._proxy.Brightness;
        const visible = Number.isInteger(backlight) && backlight >= 0;
        item.visible = visible;
        if (!visible)
            return;
        let overlay = this._settings.get_double('current-brightness');
        // the keys raised the backlight: the overlay has no business dimming now
        if (backlight > 0 && overlay < 1) {
            overlay = 1;
            this._settings.set_double('current-brightness', 1);
        }
        item._changeSlider(join(backlight, overlay, this._min));
    }

    destroy() {
        if (!this._gnomeHandler)
            return;
        const item = this._item;
        this._settings.disconnectObject(this);
        this._grid.disconnectObject(this);
        if (this._overlaySlider) {
            this._overlaySlider.disconnectObject(this);
            this._overlaySlider.show();
        }
        item.slider.disconnect(item._sliderChangedId);
        item._sliderChangedId = item.slider.connect('notify::value', item._sliderChanged.bind(item));
        delete item._sync;
        item._sync();
        this._gnomeHandler = 0;
    }
}
