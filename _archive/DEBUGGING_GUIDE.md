# Territory Conquest - Debugging Guide

## Issue: Territory Not Being Written to Database

### Symptoms
- User clicks "Complete Territory" in index2.html
- No error message appears
- Territory does not appear in database
- Map popups still show old territories only

### Root Causes Fixed

1. **Polygon Deserialization Issue**
   - **Problem**: Database territories have `.polygon` (GeoJSON format), but conflict resolver expected `.points`
   - **Fix**: Added deserialization in both `detectTerritoryType()` and `resolveConflicts()` methods in conflict-resolver.js
   - **Status**: ✅ FIXED

2. **Missing Error Handling**
   - **Problem**: Errors in ConflictResolver were not caught, promise chain could fail silently
   - **Fix**: Added try/catch blocks and comprehensive console logging in submitTerritory() functions
   - **Status**: ✅ FIXED

3. **Missing Return Statements**
   - **Problem**: Promise chains weren't returning properly when no conflicts
   - **Fix**: Changed `.then()` chains to explicitly return Promise.resolve() when appropriate
   - **Status**: ✅ FIXED

### Debugging Steps

#### Step 1: Open Browser Console
- Press F12 or Right-Click → Inspect → Console tab
- Check for any error messages (red text)

#### Step 2: Test with Logging Enabled
The following messages should appear in the console when completing a territory:

```
// After starting drawing:
Signed in with user ID: <user_id>

// When completing territory:
Territory type detected: isolated
Territory to submit: {
  userId: <user_id>,
  userName: "YourName",
  area: 1.23,
  type: "isolated",
  timestamp: 1717538654321
}
Territory added with ID: <doc_id>
```

#### Step 3: Verify Firebase Credentials
- Open `firebase-config.js`
- Verify all fields are filled:
  - `apiKey`
  - `authDomain`
  - `projectId`
  - `storageBucket`
  - `messagingSenderId`
  - `appId`

If empty, the app won't connect to Firebase.

#### Step 4: Check Firebase Console
1. Go to https://console.firebase.google.com/
2. Select your project
3. Go to Firestore Database
4. Look for "territories" collection
5. Check if new documents are being added

#### Step 5: Verify Firestore Security Rules
- In Firebase Console → Firestore → Rules
- Should look like:
  ```
  match /territories/{document=**} {
    allow read, write: if request.auth != null;
  }
  ```

If rules are too restrictive, documents won't be created.

### Testing Checklist

- [ ] Console shows "Signed in with user ID: ..."
- [ ] No red error messages in console
- [ ] "Complete Territory" button doesn't show "Failed to submit" message
- [ ] Status changes to "Submitting territory..."
- [ ] Console shows "Territory to submit: ..." log
- [ ] Console shows "Territory added with ID: ..." after successful submission
- [ ] Territory appears on map
- [ ] Territory appears in Firestore console

### Common Issues & Solutions

**Issue: "Authentication failed: please reload page"**
- Solution: Refresh the page and ensure you see "Signed in with user ID" message
- Check Firebase credentials in firebase-config.js

**Issue: "Territory overlaps with existing claim - last timestamp wins"**
- Solution: This is normal if you're drawing in an area someone else claimed
- Draw in a new area without overlaps

**Issue: "Route too short - need at least 10 GPS points" (GPS mode)**
- Solution: Record more GPS points before stopping. Move around more.

**Issue: "Loop not closed - you are Xm from start point"**
- Solution: Close your loop within 10 meters of where you started
- Zoom in on map to see start point marker

**Issue: "Territory too small - X km² (minimum 1 km²)"**
- Solution: Draw a larger territory. 1 km² = ~1km × 1km square
- For manual mode, click points further apart

**Issue: Console shows error about TerritoryLib or ConflictResolver**
- Solution: 
  - Verify library files are in the same directory as HTML files
  - Check HTML has correct script imports in `<head>`
  - Refresh browser cache (Ctrl+Shift+R or Cmd+Shift+R)

### How to View Firebase Data

1. **Firestore Console**:
   - https://console.firebase.google.com/ → Your Project → Firestore Database
   - Click "territories" collection
   - View all documents and their fields

2. **In Browser Console**:
   ```javascript
   // Query all territories
   db.collection('territories').get().then(snap => {
     snap.forEach(doc => console.log(doc.id, doc.data()));
   });
   ```

### Recent Fixes Applied

**File: conflict-resolver.js**
- Added polygon deserialization in `detectTerritoryType()`
- Added polygon deserialization in `resolveConflicts()`
- Added null checks for empty territory arrays
- Improved error handling

**File: index2.html (Manual Drawing)**
- Enhanced error handling in `submitTerritory()`
- Added console.log for debugging
- Added userId check before submission
- Added userName check before submission
- Explicit Promise.resolve() returns

**File: index.html (GPS Tracking)**
- Same error handling improvements as index2.html
- Console logging for debugging
- Proper promise chain handling

### Next Steps if Still Failing

1. **Clear browser cache**: Ctrl+Shift+Delete, select "Cached images and files", clear
2. **Reload page**: Ctrl+F5 or Cmd+Shift+R
3. **Check Firebase**:
   - Go to Authentication in Firebase Console
   - Verify Anonymous auth is enabled
   - Go to Firestore Database
   - Check security rules allow writes
4. **Open developer tools**: F12 → Console
   - Look for red error messages
   - Copy-paste the full error and search online
5. **Try the other mode**: 
   - If index2.html fails, try index.html (GPS mode)
   - If index.html fails, try index2.html (manual mode)

### Report Additional Issues

If the territory still won't save after checking all above:

1. Open browser console (F12)
2. Try to submit a territory
3. Copy all console messages (red errors especially)
4. Share what you see

Look for:
- JavaScript errors
- Firebase permission errors
- Network errors
- "Failed to submit" messages with specific error details

### Performance Notes

- First territory creation may take 1-2 seconds (Firebase initialization)
- Subsequent territories should be faster
- If over 30 existing territories, conflict detection may take 2-3 seconds
- This is normal; optimization coming in future versions
