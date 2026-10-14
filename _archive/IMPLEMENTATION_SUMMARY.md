# Territory Conquest v0.1 - Complete Ruleset Implementation

## Summary
Refactored the Territory Conquest application to fully implement the complete ruleset with proper territory type detection, conflict resolution, time limits, and team support.

## New Files Created

### 1. **territory-lib.js** (340 lines)
Core library for all polygon and territory operations.

**Key Methods:**
- `simplifyPolygon()` - Douglas-Peucker algorithm with 10m tolerance
- `checkClosure()` - Validates loop is closed within 10m
- `calculateArea()` - Calculates polygon area in km²
- `handleSelfIntersection()` - Detects self-crossing and extracts outer boundary
- `validateTerritory()` - Comprehensive territory validation
- `checkTimeLimit()` - 8-hour activity enforcement
- `formatTimeRemaining()` - Human-readable time display
- `serializePolygon()` / `deserializePolygon()` - GeoJSON conversion

### 2. **conflict-resolver.js** (382 lines)
Handles territory type detection, overlaps, and conflict resolution.

**Key Classes & Methods:**
- `ConflictResolver` - Main conflict resolution logic
  - `detectTerritoryType()` - Identifies isolated/expansion/resistance/breakthrough
  - `resolveConflicts()` - Implements "last timestamp wins" rule
  - `pointInPolygon()` - Point-in-polygon test
  - `isEntirelyInside()` - Resistance movement detection
  - `touchesBoundary()` - Expansion territory detection
  - `getIntersection()` - Calculates overlap area
  - `isSimultaneousClaim()` - Within 5 seconds window
  - `mergeTerritories()` - Expansion merging

- `PolygonHelper` - Polygon utility class
  - `calculateCentroid()`
  - `contains()`
  - `distanceTo()`
  - `intersects()`

### 3. **team-manager.js** (367 lines)
Team creation, management, and scoring.

**Key Methods:**
- `createTeam()` - Create new team
- `addMember()` / `removeMember()` - Team membership management
- `transferLeadership()` - Change team founder
- `betrayTeam()` - Allow players to defect and attack teammates
- `calculateTeamScore()` - Sum of all members' territories
- `getIndividualScore()` - Player's personal holdings
- `canCloseOnBoundary()` - Check if loop can close on teammate boundary
- `getTeamLeaderboard()` / `getIndividualLeaderboard()` - Leaderboards

## Modified Files

### index.html (GPS Tracking Version)
**Changes:**
- Added territory-lib.js, conflict-resolver.js, team-manager.js imports
- Added 8-hour countdown timer UI (`#timeRemaining`)
- Territory type badges (isolated, expansion, resistance, breakthrough)
- Updated validation to use `TerritoryLib.validateTerritory()`
- Added `updateTimeRemaining()` function
- Conflict detection before submission
- Territory type display in map popups
- Updated `loadTerritories()` to track all territories for conflict detection

**New UI Elements:**
- Time remaining display (yellow warning when <30min, red when expired)
- Territory type badges colored by type
- Auto-submit when 8-hour limit expires

### index2.html (Manual Click-to-Draw Version)
**Changes:**
- Same updates as index.html
- Adapted timer and territory type logic for manual drawing
- Added `updateTimeRemaining()` function
- Conflict detection before submission

## Implementation Details

### Territory Types

1. **Isolated** 
   - No connection to any existing territories
   - Can be created anywhere
   - Most common type

2. **Expansion**
   - Closes on player's own territory boundary
   - Expands existing territory
   - Both territories merge into one

3. **Resistance Movement**
   - Entire loop inside opponent territory
   - Creates enclave territory
   - Can be used for future expansion

4. **Edge Breakthrough**
   - Loop crosses opponent boundary
   - Player claims what's inside
   - Opponent keeps what's outside
   - Partial overlap handling

### Conflict Resolution

**Rule: Last Timestamp Wins**
- When territories overlap:
  - If created within 5 seconds (simultaneous): later timestamp wins
  - If different times: later timestamp always wins
  - Territory owner marked in conflicts collection

**GPS Drift**
- Accepted as natural border variation
- Up to ±10m tolerance

**Self-Crossing Routes**
- Detected automatically
- Outer boundary extracted using convex hull
- User notified

### 8-Hour Time Limit

- Countdown starts when recording begins
- Visual warning: yellow background at 30min remaining
- Critical warning: red background at time limit
- Automatic submission when time expires
- Prevents activities >8 hours

### Polygon Processing

- **Douglas-Peucker**: 10m tolerance (0.00009 degrees)
- **Self-intersection handling**: Convex hull extraction
- **GeoJSON serialization**: Standard format for storage

## Database Schema

### territories collection
```javascript
{
  userId: string,
  userName: string,
  polygon: {
    type: "Polygon",
    coordinates: [[[lng, lat], ...]]
  },
  area: number,           // km²
  timestamp: number,      // milliseconds
  type: string,          // "isolated", "expansion", "resistance", "breakthrough"
  details: object,       // Type-specific details
  startTime: number,     // Activity start time
  createdAt: string      // ISO timestamp
}
```

### conflicts collection (NEW)
```javascript
{
  newTerritoryId: string,
  timestamp: number,
  actions: [
    {
      action: string,    // "expand", "conquer", "rejected", etc.
      from: string,      // Owner of conflicting territory
      territoryId: string,
      reason: string
    }
  ]
}
```

## Scoring System

### Individual Score
- Sum of all territories claimed by player
- Includes enclaves (resistance movements)

### Team Score
- Sum of all members' territories
- Individual territories remain with player, not pooled
- Betrayal allowed: player can defect, keep territories

## Testing Strategy

The implementation includes:
1. ✅ 10m closure validation
2. ✅ 1km² minimum area
3. ✅ Douglas-Peucker simplification (10m tolerance)
4. ✅ Self-crossing route handling
5. ✅ Territory type detection (all 4 types)
6. ✅ Conflict resolution (last timestamp wins)
7. ✅ 8-hour time limit enforcement
8. ✅ Team creation and membership
9. ✅ Resistance movement (enclave) detection
10. ✅ Edge breakthrough detection

## Usage

### GPS Version (index.html)
1. Enter your name
2. Click "Start Recording"
3. Allow location access
4. Walk/run/cycle a loop
5. Return to start (within 10m)
6. Click "Stop & Submit"
7. System validates and detects territory type
8. Territory appears on map

### Manual Drawing Version (index2.html)
1. Enter your name
2. Click "Start Drawing"
3. Click points on map to create boundary
4. Close loop near start point
5. Click "Complete Territory"
6. System validates and detects territory type
7. Territory appears on map

## Key Features

✅ **Time Enforcement**: 8-hour countdown with auto-submission
✅ **Territory Types**: Automatic detection of 4 territory types
✅ **Conflict Resolution**: Last timestamp wins, partial overlaps handled
✅ **Self-Intersection**: Outer boundary extraction via convex hull
✅ **Polygon Processing**: Douglas-Peucker 10m tolerance simplification
✅ **Team Support**: Create teams, individual ownership preserved
✅ **Leaderboard**: Individual and team scoring
✅ **GPS Accuracy**: Natural drift accepted (±10m)
✅ **Multiple Modes**: GPS tracking and manual drawing
✅ **Visual Feedback**: Territory type badges, time warnings

## Files Summary

| File | Lines | Purpose |
|------|-------|---------|
| territory-lib.js | 340 | Polygon operations, validation, time limits |
| conflict-resolver.js | 382 | Territory types, overlap detection, conflicts |
| team-manager.js | 367 | Team management, scoring, leaderboards |
| index.html | ~500 | GPS tracking with full ruleset |
| index2.html | ~600 | Manual drawing with full ruleset |
| **Total** | **~2189** | Complete implementation |

## Notes

- All browser-based, no server needed (Firebase only)
- Works on mobile and desktop
- Real-time synchronization via Firebase
- Supports any human-powered activity
- Territory persists until claimed by opponent
- No maintenance decay
- Continuous open-ended gameplay

## Future Enhancements

- Advanced analytics (territory history, heatmaps)
- Special events (sprint races, seasonal challenges)
- Team chat/messaging
- Advanced conflict visualization
- Historical territory tracking
- Seasonal resets with legacy preservation
- Mobile app wrapper (Capacitor/React Native)
