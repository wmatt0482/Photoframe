#pragma once
#include <Arduino.h>

// Wi-Fi for the frame: the networks it remembers, and the setup mode it offers
// when none of them is in range.
//
// Networks come from three places: the one built in at flash time (config.h),
// ones added in the phone app (collected from the server at a check-in), and
// ones typed into the setup page the frame serves itself.

// Joins the best network the frame knows. False if none could be joined.
bool netConnect();

// Applies the server's list of changes, one per line with values in hex:
//   A <name> <password or ->    remember this network
//   D <name>                    forget this network
void netApplyChanges(const char *text);

// The revision of the server's list the frame has applied (0 = none yet).
uint32_t netRev();
void netSetRev(uint32_t rev);

// Shows the "Set up Wi-Fi" screen, becomes a hotspot and serves a page where a
// network can be chosen. `frame` is the display buffer; `orientation` is what
// the server last said ("landscape", "portrait", with "-flip" for upside down).
// Returns true once the frame has joined a network and remembered it.
bool netSetupMode(uint8_t *frame, const String &orientation);
