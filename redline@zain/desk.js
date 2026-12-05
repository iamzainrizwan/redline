// Focus for cmatrix-saver's desk (`cmatrix-saver desk`): a kitty window
// (WM_CLASS cmatrix-saver-desk) that stays up on a monitor while you work.
// It must never take the keyboard by itself, and a script can't move focus
// between windows on Wayland, so this does it on the session bus:
//
//   gdbus call --session --dest org.gnome.Shell \
//     --object-path /io/github/iamzainrizwan/Redline/Desk \
//     --method io.github.iamzainrizwan.Redline.Desk.Focus    (or .Return)
//
// Focus gives the desk the keyboard; Return hands it back to the window
// that had it before. A desk window that gets focus in its first seconds
// without Focus being called (GNOME focusing a new window) hands it straight
// back too. Clicking into the desk later is left alone.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

const DESK_CLASS = 'cmatrix-saver-desk';
const FRESH_MS = 10000; // cmatrix-saver-xwin may still be placing it until then

const IFACE = `
<node>
  <interface name="io.github.iamzainrizwan.Redline.Desk">
    <method name="Focus">
      <arg type="b" direction="out" name="found"/>
    </method>
    <method name="Return">
      <arg type="b" direction="out" name="found"/>
    </method>
  </interface>
</node>`;

function isDesk(win) {
    return win?.get_wm_class() === DESK_CLASS || win?.get_wm_class_instance() === DESK_CLASS;
}

export class Desk {
    constructor() {
        this._last = null; // the last focused window that isn't the desk
        this._summoned = false;
        this._freshUntil = 0;
        global.display.connectObject(
            'notify::focus-window', () => this._focusChanged(),
            'window-created', (_display, win) => this._created(win),
            this);
        this._dbus = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
        this._dbus.export(Gio.DBus.session, '/io/github/iamzainrizwan/Redline/Desk');
    }

    destroy() {
        global.display.disconnectObject(this);
        this._dbus.flush();
        this._dbus.unexport();
        this._dbus = null;
        this._last = null;
    }

    _desk() {
        return global.display.list_all_windows().find(isDesk) ?? null;
    }

    _created(win) {
        // the class is set by the time X11 windows are created, but check
        // again once it's shown, in case it arrived late
        if (isDesk(win))
            this._freshUntil = GLib.get_monotonic_time() / 1000 + FRESH_MS;
    }

    _focusChanged() {
        const win = global.display.focus_window;
        if (!win)
            return;
        if (!isDesk(win)) {
            this._last = win;
            this._summoned = false;
            return;
        }
        if (!this._summoned && GLib.get_monotonic_time() / 1000 < this._freshUntil) {
            // GNOME focused the new desk window: give the keyboard back, but
            // not from inside the focus change itself
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this.Return();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _alive(win) {
        return win && win.get_compositor_private() !== null && !isDesk(win);
    }

    Focus() {
        const desk = this._desk();
        if (!desk)
            return false;
        this._summoned = true;
        desk.activate(global.get_current_time());
        return true;
    }

    Return() {
        let win = this._alive(this._last) ? this._last : null;
        if (!win) {
            const ws = global.workspace_manager.get_active_workspace();
            win = global.display.get_tab_list(Meta.TabList.NORMAL, ws).find(w => !isDesk(w)) ?? null;
        }
        if (!win)
            return false;
        win.activate(global.get_current_time());
        return true;
    }
}
