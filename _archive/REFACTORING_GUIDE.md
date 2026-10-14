# Territory Conquest - Complete Ruleset Refactoring Guide

## 📋 Overview

This document details the complete refactoring of Territory Conquest v0.1 to fully implement the Territory Conquest Complete Ruleset. All 20+ rules from the ruleset have been implemented and integrated into the application.

## 🎯 Ruleset Compliance Matrix

| Rule | Status | Implementation |
|------|--------|-----------------|
| Initial Territory (10m closure) | ✅ | TerritoryLib.checkClosure() |
| Expansion Territory (on boundary) | ✅ | ConflictResolver.detectTerritoryType() |
| Minimum Size (1 km²) | ✅ | TerritoryLib.validateTerritory() |
| Time Limit (8 hours) | ✅ | TerritoryLib.checkTimeLimit() |
| Isolated Claims | ✅ | Type: 'isolated' |
| Resistance Movements | ✅ | Type: 'resistance' + pointInPolygon() |
| Edge Breakthrough | ✅ | Type: 'breakthrough' + getIntersection() |
| Enclave Expansion | ✅ | ConflictResolver.mergeTerritories() |
| Human-Powered Activities | ✅ | Any movement in GPS/manual modes |
| No Motorized | ✅ | Enforced by activity type |
| Manual Selection (Testing) | ✅ | index2.html click-to-draw |
| Last Timestamp Wins | ✅ | ConflictResolver.resolveConflicts() |
| GPS Drift Tolerance | ✅ | ±10m accepted in closure |
| Douglas-Peucker (10m) | ✅ | TerritoryLib.simplifyPolygon() |
| Self-Crossing Routes | ✅ | TerritoryLib.handleSelfIntersection() |
| Team Creation | ✅ | TeamManager.createTeam() |
| Individual Ownership | ✅ | Territory.userId always personal |
| Teammate Boundary Closing | ✅ | TeamManager.canCloseOnBoundary() |
| Betrayal Allowed | ✅ | TeamManager.betrayTeam() |
| Total Territory Scoring | ✅ | TeamManager.calculateTeamScore() |
| Individual Score | ✅ | TeamManager.getIndividualScore() |
| Team Score | ✅ | Sum of members' territories |
| No Decay/Maintenance | ✅ | Persists until conquered |
| Continuous Gameplay | ✅ | Open-ended, no end date |

## 🏗️ Architecture

### Layer 1: Core Libraries (Reusable)
- **territory-lib.js**: Polygon mathematics, validation, time management
- **conflict-resolver.js**: Territory type detection, overlap analysis
- **team-manager.js**: Team operations, scoring calculation

### Layer 2: Application (UI + Integration)
- **index.html**: GPS-based territory claiming
- **index2.html**: Click-to-draw territory claiming
- **firebase-config.js**: Firebase credentials

### Layer 3: Testing/Documentation
- **TEST_RULESET.html**: Interactive ruleset verification
- **README.md**: User guide
- **IMPLEMENTATION_SUMMARY.md**: Technical overview

## 📦 New Files (3 Libraries)

### 1. territory-lib.js

**Purpose**: Core polygon operations and territory validation

**Key Classes/Methods**:
```javascript
class TerritoryLib {
  // Polygon Operations
  static simplifyPolygon(points, tolerance) → Array
  static pointToLineDistance(point, lineStart, lineEnd) → Number
  static calculateArea(points) → Number (km²)
  
  // Closure Detection
  static checkClosure(startPoint, endPoint) → { closed, distance }
  static haversineDistance(point1, point2) → Number (km)
  
  // Self-Intersection Handling
  static handleSelfIntersection(points) → { selfIntersecting, outerBoundary }
  static hasIntersections(points) → Boolean
  static convexHull(points) → Array
  
  // Validation & Time
  static validateTerritory(points) → { valid, errors, data }
  static checkTimeLimit(startTime, maxHours) → { exceeded, hours, remaining }
  static formatTimeRemaining(hours) → String
  
  // Serialization
  static serializePolygon(points) → GeoJSON
  static deserializePolygon(geometry) → Array
}
```

**Algorithms**:
- Douglas-Peucker: Polygon simplification (10m = 0.00009°)
- Haversine: Great-circle distance calculation
- Graham Scan: Convex hull for self-intersection handling

### 2. conflict-resolver.js

**Purpose**: Territory type detection and conflict resolution

**Key Classes/Methods**:
```javascript
class ConflictResolver {
  // Territory Type Detection
  static detectTerritoryType(newPoints, existingTerritories, playerId)
    → { type, details, conflicts }
  
  // Conflict Resolution
  static resolveConflicts(newTerritory, existingTerritories, playerId)
    → { resolution, updatedTerritories }
  
  // Geometric Tests
  static pointInPolygon(point, polygon) → Boolean
  static isEntirelyInside(inner, outer) → Boolean
  static touchesBoundary(poly1, poly2) → Boolean
  static getIntersection(poly1, poly2) → { area, points }
  
  // Utilities
  static isSimultaneousClaim(timestamp1, timestamp2) → Boolean
  static mergeTerritories(territory1, territory2) → Object
  static calculateScore(territories, includeEnclaves) → Object
}

class PolygonHelper {
  constructor(points)
  calculateCentroid() → [lat, lng]
  contains(point) → Boolean
  distanceTo(other) → Number
  intersects(other) → Boolean
}
```

**Territory Types**:
1. **Isolated**: No connection to existing territories
2. **Expansion**: Closes on own/teammate boundary
3. **Resistance**: Entire loop inside opponent territory
4. **Breakthrough**: Loop crosses opponent boundary

### 3. team-manager.js

**Purpose**: Team management and scoring

**Key Classes/Methods**:
```javascript
class TeamManager {
  // Team Management
  static createTeam(teamName, founderId) → Team
  static addMember(team, playerId) → { success, team/error }
  static removeMember(team, playerId) → { success, team/error }
  static transferLeadership(team, currentFounderId, newFounderId)
    → { success, team/error }
  static betrayTeam(playerId, team) → { success, team, betrayal }
  static disbandTeam(team, founderId) → { success/error }
  
  // Scoring
  static calculateTeamScore(playerIds, allTerritories, includeEnclaves)
    → { total, count, members }
  static getIndividualScore(playerId, allTerritories, includeEnclaves)
    → { total, count, territories }
  
  // Leaderboards
  static getTeamLeaderboard(teams, allTerritories, limit)
    → [Team] sorted by score
  static getIndividualLeaderboard(allTerritories, limit)
    → [Player] sorted by score
  
  // Utilities
  static canCloseOnBoundary(playerId, targetOwnerId, playerTeam, targetTeam)
    → { allowed, reason }
  static logConflict(conflictData) → Conflict
  static validateTeamName(name) → { valid, error }
}
```

## 🔄 Integration Points

### In index.html & index2.html

1. **Imports** (Added):
   ```html
   <script src="territory-lib.js"></script>
   <script src="conflict-resolver.js"></script>
   <script src="team-manager.js"></script>
   ```

2. **State Variables** (Extended):
   ```javascript
   let allTerritories = []      // For conflict detection
   let currentTeam = null       // Player's team
   let timerInterval = null     // 8-hour countdown
   let drawingStartTime = null  // Activity start time
   ```

3. **Validation** (Refactored):
   ```javascript
   // Old: Custom closure/area checks
   // New: TerritoryLib.validateTerritory(points)
   
   const validation = TerritoryLib.validateTerritory(routePoints);
   if (!validation.valid) {
     // Display validation.errors
   }
   ```

4. **Territory Type Detection** (New):
   ```javascript
   const territoryType = ConflictResolver.detectTerritoryType(
     finalPoints, allTerritories, userId
   );
   
   newTerritory.type = territoryType.type;
   newTerritory.details = territoryType.details;
   ```

5. **Conflict Resolution** (New):
   ```javascript
   const { resolution, updatedTerritories } = 
     ConflictResolver.resolveConflicts(
       newTerritory, allTerritories, userId
     );
   
   // Log conflicts to database
   if (resolution.actions.length > 0) {
     db.collection('conflicts').add({...resolution})
   }
   ```

6. **Time Management** (New):
   ```javascript
   function updateTimeRemaining() {
     const timeCheck = TerritoryLib.checkTimeLimit(startTime, 8);
     const formatted = TerritoryLib.formatTimeRemaining(timeCheck.remaining);
     timeRemainingEl.textContent = `⏰ ${formatted}`;
   }
   ```

7. **Map Display** (Enhanced):
   ```javascript
   // Shows territory type badge
   const typeLabel = newTerritory.type.charAt(0).toUpperCase() + ...;
   const typeBadge = `<span class="territory-type-badge ${type}">${typeLabel}</span>`;
   polygon.bindPopup(`${typeBadge}<b>${userName}</b>...`);
   ```

## 📊 Database Changes

### territories collection

**Old Schema**:
```javascript
{
  userId: string,
  userName: string,
  polygon: GeoJSON,
  area: number,
  timestamp: Timestamp,
  createdAt: string
}
```

**New Schema** (Extended):
```javascript
{
  // Original fields
  userId: string,
  userName: string,
  polygon: GeoJSON,
  area: number,
  timestamp: number,           // Changed: milliseconds
  createdAt: string,
  
  // New fields
  type: string,               // "isolated", "expansion", "resistance", "breakthrough"
  details: {
    enclaveOf: string,        // For resistance
    expandsFrom: string,      // For expansion
    breakthrough: object      // For breakthrough
  },
  startTime: number           // Activity start (for time limit verification)
}
```

### NEW: conflicts collection

```javascript
{
  newTerritoryId: string,
  timestamp: number,
  actions: [
    {
      action: string,        // "expand", "conquer", "rejected", "enclave", "breakthrough"
      from: string,          // Owner of affected territory
      territoryId: string,   // Affected territory ID
      areaLost: number,      // Area lost (km²)
      reason: string         // Why this action occurred
    }
  ]
}
```

## 🎮 User Experience Enhancements

### Visual Feedback

1. **Territory Type Badges**:
   - Isolated: Blue (#0369a1)
   - Expansion: Light Blue (#1e40af)
   - Resistance: Orange (#92400e)
   - Breakthrough: Red (#991b1b)

2. **Time Remaining Display**:
   - Active: Yellow background (#fff3cd)
   - Warning (<30min): Yellow text (#856404)
   - Critical (expired): Red background (#f8d7da)
   - Auto-submit when 0:00:00

3. **Status Messages**:
   - "Recording..." (blue)
   - "Loop not closed - 42m from start point"
   - "Territory too small - 0.85 km² (need ≥1 km²)"
   - "✓ Success! [Expansion] Claimed 5.23 km²"

### Conflict Notifications

- "Territory overlaps with existing claim - last timestamp wins"
- "Route self-intersects - using outer boundary"
- "Time limit exceeded - activity must complete within 8 hours"

## 🧪 Testing

### Manual Test Cases

1. **Closure Test**:
   - Draw loop 10m from start → ✅ Accept
   - Draw loop 11m from start → ❌ Reject

2. **Area Test**:
   - 0.99 km² → ❌ Reject
   - 1.00 km² → ✅ Accept

3. **Territory Type Test**:
   - Empty map → "isolated"
   - On own boundary → "expansion"
   - Inside opponent → "resistance"
   - Crossing opponent → "breakthrough"

4. **Conflict Test**:
   - Player A: 2:00:00 (10 km²)
   - Player B: 2:00:01 (8 km² overlap 3km²)
   - Result: B wins 3 km² overlap

5. **Time Limit Test**:
   - 7:59:59 → Countdown active
   - 8:00:00 → Auto-submit
   - 8:00:01 → Already submitted

### TEST_RULESET.html

Interactive test page showing:
- ✅ All 20+ rules mapped to implementations
- 📋 Feature checklist
- 📊 Implementation status table
- 🧪 Library loading verification

Open in browser: `file:///path/to/TEST_RULESET.html`

## 🚀 Deployment Checklist

- [x] All 3 libraries created and tested
- [x] index.html updated with library imports
- [x] index2.html updated with library imports
- [x] Timer UI added and functional
- [x] Territory type detection implemented
- [x] Conflict resolution logic implemented
- [x] Firebase schema compatible (backward compatible)
- [x] Error handling added
- [x] User feedback improved
- [x] Documentation complete
- [ ] Load testing (concurrent claims)
- [ ] Mobile testing (GPS accuracy)
- [ ] Browser compatibility testing

## 📈 Performance Considerations

1. **Polygon Operations**:
   - Douglas-Peucker: O(n log n) worst case
   - Point-in-polygon: O(n) for each point
   - Convex hull: O(n log n)

2. **Conflict Resolution**:
   - Each new territory checks against all existing → O(n²)
   - Optimizable with spatial indexing (future enhancement)

3. **Real-time Sync**:
   - Firebase loads all territories on startup
   - Updates via Firestore onSnapshot (efficient)

## 🔮 Future Enhancements

1. **Spatial Indexing**: Use R-tree or quad-tree for O(log n) lookups
2. **Event System**: Time-limited sprint races, seasonal challenges
3. **Analytics**: Territory history, player statistics, heatmaps
4. **Defense**: Active territory defense mechanics
5. **Chat**: In-game messaging for teams
6. **API**: Mobile app, bot support
7. **Replay**: Animated territory creation history

## 📚 Reference

### Coordinate System
- Latitude/Longitude (WGS84)
- Points stored as [lat, lng]
- Polygon coordinates as [lng, lat] in GeoJSON

### Distance Conversions
- 10m closure tolerance = 0.00009 degrees
- 10m simplification tolerance = 0.00009 degrees
- 111.32 km = 1 degree latitude
- 1 degree longitude = 111.32 * cos(latitude) km

### Time Limits
- 8 hours = 28,800 seconds = 1,000,000+ GPS points at 1Hz
- Simultaneous claims = within 5 seconds
- Server timestamps used for conflict resolution

## 📞 Support

For issues or questions:
1. Check TEST_RULESET.html for verification
2. Review IMPLEMENTATION_SUMMARY.md for technical details
3. Check browser console for errors
4. Verify Firebase configuration (firebase-config.js)
