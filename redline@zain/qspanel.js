// Quick settings layout, kept the same in every state:
// - toggles are compact square tiles, four to a row (icon, plus the arrow
//   for ones with a menu); the panel keeps its width, the grid goes from
//   two columns to four and full-width items span all four
// - Dark Style is hidden (the rice is always dark), and so is the header's
//   screenshot button (Print Screen does it)
// - every slider keeps room for a menu arrow, shown or not, so their right
//   ends line up whether or not an app is playing (the volume arrow comes
//   and goes with mixer.js's per-app sliders)
// Every change is undone by the returned function, for the lock screen's
// disable/enable cycle.
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import {QuickMenuToggle, QuickSlider, QuickToggle} from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {gateIcon} from './util.js';

const COLUMNS = 4;
const GNOME_COLUMNS = 2; // what panel.js builds the grid with

export function compactQuickSettings(qs) {
    const undo = [];
    const grid = qs.menu._grid;
    const layout = grid.layout_manager;

    // the width two of GNOME's 12em toggles gave the panel, so it doesn't
    // shrink to the sliders' natural width once toggles are small
    const [, gridWidth] = grid.get_preferred_width(-1);
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    grid.style = `min-width: ${Math.round(gridWidth / scale)}px;`;
    grid.add_style_class_name('redline-qs-grid');
    layout.nColumns = COLUMNS;
    undo.push(() => {
        layout.nColumns = GNOME_COLUMNS;
        grid.style = null;
        grid.remove_style_class_name('redline-qs-grid');
    });

    // full width means GNOME's 2 columns; other extensions set their span
    // after adding the item, so watch the span as well as additions
    const spans = new Map();
    const widen = child => {
        if (child === qs.menu._overlay || spans.has(child))
            return;
        const meta = layout.get_child_meta(grid, child);
        const fix = () => {
            if (meta.columnSpan === GNOME_COLUMNS)
                meta.columnSpan = COLUMNS;
        };
        spans.set(child, [meta, meta.connect('notify::column-span', fix)]);
        fix();
    };

    const tiles = new Map();
    const compact = child => {
        let contents = null;
        if (child instanceof QuickMenuToggle)
            contents = child._box.get_first_child();
        else if (child instanceof QuickToggle)
            contents = child;
        if (!contents || tiles.has(child))
            return;
        child.add_style_class_name('redline-qs-tile');
        const titleBox = contents._title.get_parent();
        const icon = contents._icon;
        const iconLayout = [icon.x_expand, icon.x_align];
        icon.x_expand = true;
        icon.x_align = Clutter.ActorAlign.CENTER;
        // the title goes (the arrow's menu header still names it)
        const ungate = gateIcon(titleBox, () => false);
        contents.add_style_class_name('redline-qs-tile-contents');
        tiles.set(child, () => {
            child.remove_style_class_name('redline-qs-tile');
            contents.remove_style_class_name('redline-qs-tile-contents');
            [icon.x_expand, icon.x_align] = iconLayout;
            ungate();
        });
    };

    const arrows = new Map();
    const keepArrowRoom = child => {
        if (!(child instanceof QuickSlider) || arrows.has(child))
            return;
        const button = child._menuButton;
        // GNOME binds the arrow's visibility to menu-enabled; this runs after
        const sync = () => {
            button.visible = true;
            button.opacity = child.menuEnabled ? 255 : 0;
            button.reactive = child.menuEnabled;
            button.can_focus = child.menuEnabled;
        };
        arrows.set(child, [child.connect('notify::menu-enabled', sync), () => {
            button.visible = child.menuEnabled;
            button.opacity = 255;
            button.reactive = true;
            button.can_focus = true;
        }]);
        sync();
    };

    const each = child => {
        widen(child);
        compact(child);
        keepArrowRoom(child);
    };
    grid.get_children().forEach(each);
    grid.connectObject('child-added', (_grid, child) => each(child), spans);
    undo.push(() => {
        grid.disconnectObject(spans);
        for (const [child, [meta, id]] of spans) {
            meta.disconnect(id);
            if (meta.columnSpan === COLUMNS && grid.contains(child))
                meta.columnSpan = GNOME_COLUMNS;
        }
        tiles.forEach(restore => restore());
        for (const [child, [id, restore]] of arrows) {
            child.disconnect(id);
            restore();
        }
    });

    const dark = qs._darkMode?.quickSettingsItems[0];
    if (dark)
        undo.push(gateIcon(dark, () => false));

    const header = qs._system?._systemItem?.child;
    const screenshot = header?.get_children().find(c => c.icon_name === 'screenshooter-symbolic');
    if (screenshot)
        undo.push(gateIcon(screenshot, () => false));
    qs._system?._systemItem?.add_style_class_name('redline-qs-header');
    undo.push(() => qs._system?._systemItem?.remove_style_class_name('redline-qs-header'));

    return () => undo.reverse().forEach(f => f());
}
