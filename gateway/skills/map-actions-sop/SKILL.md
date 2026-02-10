---
name: map-actions-sop
description: SOP for common map actions. Use when users want to search places, plan routes, generate navigation links, estimate commute time, or compare routes.
---

# Map Actions SOP (map-actions-sop)

## Goal
Convert the user's map-related request into clear next steps: missing information to collect, available options, and executable text that can be sent back on WhatsApp.

## Flow
1) Identify intent
   - Search places / choose a store
   - Plan a route (origin/destination/time/transport mode)
   - Compare multiple destinations or transport modes

2) Ask follow-up questions when information is missing (prioritize the fewest questions)
   - Origin/destination unclear: ask the single most critical question first (for example: "Where are you leaving from?")
   - Time unclear and materially affects the result: ask "Do you want to leave now or at a specific time?"
   - Transport mode unclear: provide options for the user to choose (walking/bus/subway/driving/ride-hailing)

3) Output options
   - Provide 2-3 route/place options and explain tradeoffs (fastest/cheapest/fewer transfers/more reliable)
   - If tools/data are temporarily unavailable: state that clearly and give an actionable fallback (ask the user to send location/address)

## Output Template (send back to WhatsApp)
- Here is what I understand you need: ...
- What I need to confirm: ...
- Option A: ... (reason)
- Option B: ... (reason)
- Your choice: A / B (or provide more info)
