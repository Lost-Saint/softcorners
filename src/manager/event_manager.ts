/**
 * @file Manages connections between gnome shell events and the rounded corners
 * effect. See {@link enableEffect} for more information.
 */

import type GObject from 'gi://GObject';
import type Meta from 'gi://Meta';
import type Shell from 'gi://Shell';

import {logDebug} from '../utils/log.js';
import {prefs} from '../utils/settings.js';
import {hasMetaWindow, type RoundedWindowActor} from '../utils/types.js';
import * as handlers from './event_handlers.js';
import {asRoundedWindowActor} from './utils.js';

/**
 * The rounded corners effect has to perform some actions when differen events
 * happen. For example, when a new window is opened, the effect has to detect
 * it and add rounded corners to it.
 *
 * The `enableEffect` method handles this by attaching the necessary signals
 * to matching handlers on each effect.
 */
export function enableEffect() {
    // Update the effect when settings are changed.
    connect(prefs, 'changed', handlers.onSettingsChanged);

    const wm = global.windowManager;

    // Add the effect to all windows when the extension is enabled.
    const windowActors = global.get_window_actors();
    logDebug(`Initial window count: ${windowActors.length}`);
    for (const actor of windowActors) {
        if (hasMetaWindow(actor)) {
            applyEffectTo(actor);
        }
    }

    // Add the effect to new windows when they are opened.
    connect(
        global.display,
        'window-created',
        (_: Meta.Display, win: Meta.Window) => {
            const actor = win.get_compositor_private();

            // The compositor actor may not exist yet for some clients
            // (e.g. Electron apps spawning windows in quick succession, see
            // issue #131 where a null window object caused a fatal TypeError).
            // asRoundedWindowActor narrows the type without a cast; skip
            // windows that have no usable actor, a later signal will pick
            // them up.
            if (!asRoundedWindowActor(actor)) {
                return;
            }

            // If wm_class_instance of Meta.Window is null, wait for it to be
            // set before applying the effect.
            if (win?.wmClass === null) {
                const notifyId = win.connect('notify::wm-class', () => {
                    win.disconnect(notifyId);
                    // Re-fetch instead of using the captured actor: the
                    // window may have been destroyed and recreated between
                    // the two signals.
                    const current = win.get_compositor_private();
                    if (asRoundedWindowActor(current)) {
                        applyEffectTo(current);
                    }
                });
            } else {
                applyEffectTo(actor);
            }
        },
    );

    // Window minimized.
    connect(wm, 'minimize', (_: Shell.WM, actor: Meta.WindowActor) => {
        if (hasMetaWindow(actor)) handlers.onMinimize(actor);
    });

    // Window unminimized.
    connect(wm, 'unminimize', (_: Shell.WM, actor: Meta.WindowActor) => {
        if (hasMetaWindow(actor)) handlers.onUnminimize(actor);
    });

    // When closing the window, remove the effect from it.
    connect(wm, 'destroy', (_: Shell.WM, actor: Meta.WindowActor) =>
        removeEffectFrom(actor),
    );

    // When windows are restacked, the order of shadow actors as well.
    connect(global.display, 'restacked', handlers.onRestacked);
}

/** Disable the effect for all windows. */
export function disableEffect() {
    for (const actor of global.get_window_actors()) {
        removeEffectFrom(actor);
    }

    disconnectAll();
}

const connections: {
    object: GObject.Object;
    id: number;
    owner: GObject.Object;
}[] = [];

/**
 * Connect a callback to an object signal and add it to the list of all
 * connections. This allows to easily disconnect all signals when removing
 * the effect.
 *
 * @param object - The object to connect the callback to.
 * @param signal - The name of the signal.
 * @param callback - The function to connect to the signal.
 * @param owner - The object the connection belongs to, used to disconnect it
 * later. Defaults to `object`.
 */
function connect(
    object: GObject.Object,
    signal: string,
    // biome-ignore lint/suspicious/noExplicitAny: Signal callbacks can have any return args and return types.
    callback: (...args: any[]) => any,
    owner: GObject.Object = object,
) {
    connections.push({
        object,
        id: object.connect(signal, callback),
        owner,
    });
}

/**
 * Disconnect all connected signals from all actors or a specific object.
 * Pruning disconnected entries keeps the array from growing unboundedly as
 * windows are opened and closed over the lifetime of the session.
 *
 * @param owner - If provided, only disconnect signals owned by it.
 */
function disconnectAll(owner?: GObject.Object | null) {
    if (owner === null) return;
    let i = connections.length;
    while (i--) {
        const connection = connections[i];
        if (owner === undefined || connection.owner === owner) {
            connection.object.disconnect(connection.id);
            // Over time as windows open and close, connections would grow
            // indefinitely with stale entries pointing to dead window objects
            // Release the reference to the GObject so it can be garbage
            // collected after the window is closed, preventing a memory leak.
            connections.splice(i, 1);
        }
    }
}

/**
 * Apply the effect to a window.
 *
 * While {@link enableEffect} handles global events such as window creation,
 * this function handles events that happen to a specific window, like changing
 * its size or workspace.
 *
 * @param actor - The window actor to apply the effect to.
 */
function applyEffectTo(actor: RoundedWindowActor) {
    // In wayland sessions, the surface actor of XWayland clients is sometimes
    // not ready when the window is created. In this case, we wait until it is
    // ready before applying the effect.
    if (!actor.firstChild) {
        const id = actor.connect('notify::first-child', () => {
            applyEffectTo(actor);
            actor.disconnect(id);
        });

        return;
    }

    const texture = actor.get_texture();
    if (!texture) {
        return;
    }

    // Window resized.
    //
    // The signal has to be connected both to the actor and the texture. Why is
    // that? I have no idea. But without that, weird bugs can happen. For
    // example, when using Dash to Dock, all opened windows will be invisible
    // *unless they are pinned in the dock*. So yeah, GNOME is magic.
    connect(actor, 'notify::size', () => {
        if (actor.metaWindow) {
            handlers.onSizeChanged(actor);
        }
    });
    connect(texture, 'size-changed', () => {
        if (actor.metaWindow) {
            handlers.onSizeChanged(actor);
        }
    }, actor);

    // Get notified about fullscreen explicitly, since a window must not change in
    // size to go fullscreen
    connect(actor.metaWindow, 'notify::fullscreen', () => {
        if (actor.metaWindow) {
            handlers.onSizeChanged(actor);
        }
    }, actor);

    // Window focus changed.
    connect(actor.metaWindow, 'notify::appears-focused', () => {
        if (actor.metaWindow) {
            handlers.onFocusChanged(actor);
        }
    }, actor);

    // Workspace or monitor of the window changed.
    connect(actor.metaWindow, 'workspace-changed', () => {
        if (actor.metaWindow) {
            handlers.onFocusChanged(actor);
        }
    }, actor);

    handlers.onAddEffect(actor);
}

/**
 * Remove the effect from a window.
 *
 * @param actor - The window actor to remove the effect from.
 */
function removeEffectFrom(actor: Meta.WindowActor) {
    // Disconnect by owner: by the time a window is destroyed get_texture()
    // can already return null, which used to leave the texture's handler
    // (and a reference to the texture) behind for the rest of the session.
    disconnectAll(actor);

    if (hasMetaWindow(actor)) {
        handlers.onRemoveEffect(actor);
    }
}
