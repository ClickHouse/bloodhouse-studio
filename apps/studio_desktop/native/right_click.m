#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#import <stdint.h>
#import <math.h>

// pkg/ui 0.0.23 forwards AppKit right-click events to NSView but has no
// UiMetalView rightMouseDown: override to deliver them to the Blood host.
// Install a per-class override so we never touch NSView itself.
extern uint64_t blood_ui_post_event(uint64_t host, uint64_t kind, uint64_t mods, int64_t a, int64_t b);
extern float blood_ui_ui_scale(uint64_t host);

static uint32_t studio_right_mods(NSEvent *event) {
    NSEventModifierFlags flags = event.modifierFlags;
    uint32_t mods = 0u;
    if (flags & NSEventModifierFlagCommand) mods |= 1u;
    if (flags & NSEventModifierFlagShift) mods |= 2u;
    if (flags & NSEventModifierFlagOption) mods |= 4u;
    if (flags & NSEventModifierFlagControl) mods |= 8u;
    // EV_DOWN / EV_UP button bits: bits 16..17, 1 = Right.
    return mods | (1u << 16);
}

static uint64_t studio_view_shell_handle(NSView *view) {
    SEL sel = NSSelectorFromString(@"shellHandle");
    if (![view respondsToSelector:sel]) return 0u;
    NSNumber *boxed = [view valueForKey:@"shellHandle"];
    return boxed ? boxed.unsignedLongLongValue : 0u;
}

static void studio_send_right_click(NSView *view, NSEvent *event) {
    uint64_t host = studio_view_shell_handle(view);
    if (host == 0u) return;
    NSPoint pt = [view convertPoint:event.locationInWindow fromView:nil];
    float ui_scale = blood_ui_ui_scale(host);
    if (!(ui_scale > 0.0f) || !isfinite(ui_scale)) ui_scale = 1.0f;
    int64_t x = (int64_t)llround(((double)pt.x / (double)ui_scale) * 16.0);
    int64_t y = (int64_t)llround(((double)pt.y / (double)ui_scale) * 16.0);
    uint32_t mods = studio_right_mods(event);
    // Match the web host: move, right-button down, right-button up.
    blood_ui_post_event(host, 3u, mods, x, y);
    blood_ui_post_event(host, 4u, mods, x, y);
    blood_ui_post_event(host, 5u, mods, x, y);
}

static void studio_right_mouse_down(id self, SEL _cmd, NSEvent *event) {
    (void)_cmd;
    studio_send_right_click((NSView *)self, event);
}

static void studio_right_mouse_up(id self, SEL _cmd, NSEvent *event) {
    (void)self;
    (void)_cmd;
    (void)event;
}

static void studio_swizzle_right_click(const char *class_name) {
    Class cls = objc_getClass(class_name);
    if (!cls) return;
    Method inherited = class_getInstanceMethod(cls, @selector(rightMouseDown:));
    if (!inherited) return;
    const char *types = method_getTypeEncoding(inherited);
    if (!class_addMethod(cls, @selector(rightMouseDown:), (IMP)studio_right_mouse_down, types)) {
        Method own = class_getInstanceMethod(cls, @selector(rightMouseDown:));
        if (own) method_setImplementation(own, (IMP)studio_right_mouse_down);
    }
    Method up = class_getInstanceMethod(cls, @selector(rightMouseUp:));
    if (up) {
        const char *up_types = method_getTypeEncoding(up);
        if (!class_addMethod(cls, @selector(rightMouseUp:), (IMP)studio_right_mouse_up, up_types)) {
            Method own_up = class_getInstanceMethod(cls, @selector(rightMouseUp:));
            if (own_up) method_setImplementation(own_up, (IMP)studio_right_mouse_up);
        }
    }
}

__attribute__((constructor)) static void studio_install_right_click(void) {
    studio_swizzle_right_click("UiMetalView");
    studio_swizzle_right_click("UiOverlayMetalView");
}
