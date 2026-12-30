#include <stdint.h>

#ifdef __APPLE__
#include <CoreFoundation/CoreFoundation.h>
#endif

// 1 when the system asks apps to reduce motion.
uint32_t studio_prefers_reduced_motion(void) {
#ifdef __APPLE__
    Boolean known = false;
    Boolean on = CFPreferencesGetAppBooleanValue(CFSTR("reduceMotion"), CFSTR("com.apple.universalaccess"), &known);
    return known && on ? 1u : 0u;
#else
    return 0u;
#endif
}
