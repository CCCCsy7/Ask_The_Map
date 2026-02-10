# SOP Flows

## Dine Meetup SOP (Meet for food)

### Flowchart
```mermaid
flowchart TD
  A["Intent: dine meetup"] --> B{"Have participants?"}
  B -- no --> B1["Ask who is joining"] --> B
  B -- yes --> C{"Have time window?"}
  C -- no --> C1["Ask date/time"] --> C
  C -- yes --> D{"Have departure locations?"}
  D -- no --> D1["Ask each person's start location"] --> D
  D -- yes --> E{"Have travel modes?"}
  E -- no --> E1["Ask travel mode or default from memory"] --> E
  E -- yes --> F["Geocode start locations"]
  F --> G["Compute isochrones per person"]
  G --> H["Intersect isochrones"]
  H --> I["Search POIs in overlap"]
  I --> J{"Results found?"}
  J -- no --> J1["Relax constraints: expand time/radius or ask preferences"] --> I
  J -- yes --> K["Rank candidates and propose top 3"]
  K --> L["Generate routes and ETAs"]
  L --> M["Share options + routes + request selection"]
  M --> N{"Selection confirmed?"}
  N -- no --> K
  N -- yes --> O["Create reminder tasks"]
  O --> P["Send final confirmation + navigation link"]
```

### Key Nodes
- Intake: participants, time window, start locations, travel modes.
- Geocode: normalize each start location.
- Isochrone: Mapbox isochrones for equal-time zones.
- Intersection: derive common reachable area.
- POI search: Google Maps search within overlap.
- Ranking: distance fairness, rating, price fit, open hours.
- Routing: Google Maps route + ETA per person.
- Reminder: schedule and weather check.

### Missing-Info Question Templates
- Participants: "Who is joining the meetup?"
- Time: "What date and time should we meet? Please include timezone if not local."
- Start location: "Where is your starting point? An address or landmark works."
- Travel mode: "How are you traveling (drive, transit, walk, bike)?"
- Preference: "Any food type, budget, or distance preference?"

## Map Action SOP (Search, route, navigate)

### Flowchart
```mermaid
flowchart TD
  A["Intent: map action"] --> B{"Action type?"}
  B -- "search" --> C{"Have query?"}
  C -- no --> C1["Ask what to search for"] --> C
  C -- yes --> C2{"Have location bias?"}
  C2 -- no --> C3["Ask city or current area"] --> C2
  C2 -- yes --> C4["Places search"] --> C5["Return top results"]

  B -- "route" --> D{"Have origin?"}
  D -- no --> D1["Ask origin"] --> D
  D -- yes --> E{"Have destination?"}
  E -- no --> E1["Ask destination"] --> E
  E -- yes --> F{"Have travel mode/time?"}
  F -- no --> F1["Ask mode and depart/arrive time"] --> F
  F -- yes --> G["Compute route + ETA"] --> H["Share summary + link"]

  B -- "navigate" --> I{"Have destination?"}
  I -- no --> I1["Ask destination"] --> I
  I -- yes --> J["Generate route + navigation link"] --> H
```

### Missing-Info Question Templates
- Search query: "What should I search for (e.g., cafe, sushi, pharmacy)?"
- Location bias: "Which area or city should I search in?"
- Origin: "Where are you starting from?"
- Destination: "Where do you want to go?"
- Travel mode/time: "How will you travel, and when do you want to leave?"

## Reminders SOP (Derived from meetup)

### Key Steps
- Create reminder time from ETA + buffer.
- Check weather for the travel window.
- If weather risk is high, move reminder earlier and notify.
- For group chat, mention participants if channel supports tagging.

### Missing-Info Question Templates
- Reminder lead time: "How many minutes before should I remind you?"
- Weather sensitivity: "Should I adjust reminders for bad weather?"
