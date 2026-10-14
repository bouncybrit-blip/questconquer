# FIREBASE SETUP - QUICK REFERENCE

## Get Your Credentials in 5 Steps:

### 1. Create Firebase Project
→ Go to: https://console.firebase.google.com/
→ Click: "Add project"
→ Name it: "territory-conquest" (or anything)
→ Click through the wizard (disable Analytics if you want)

### 2. Get Web App Credentials
→ Click the **</>** icon (web)
→ Nickname: "demo"
→ Click "Register app"
→ **COPY the firebaseConfig object** - it looks like:

```javascript
const firebaseConfig = {
  apiKey: "AIzaSyB...",
  authDomain: "your-project.firebaseapp.com",
  projectId: "your-project",
  storageBucket: "your-project.appspot.com",
  messagingSenderId: "123456",
  appId: "1:123456:web:abc123"
};
```

→ Paste these values into `firebase-config.js`

### 3. Enable Firestore Database
→ Left sidebar: "Firestore Database"
→ Click: "Create database"
→ Choose: **"Start in test mode"**
→ Pick your location (closest to you)
→ Click: "Enable"

### 4. Enable Anonymous Auth
→ Left sidebar: "Authentication"  
→ Click: "Get started"
→ Tab: "Sign-in method"
→ Click: "Anonymous"
→ Toggle: **ON**
→ Save

### 5. Done!
→ Edit `firebase-config.js` with your credentials
→ Open `index.html` in a browser
→ Allow location access
→ Start claiming territory!

---

**Need Help?**
See README.md for detailed instructions with screenshots.

**Common Issues:**
- Can't get GPS? → Go outside or near a window
- Territories not saving? → Check browser console (F12)
- Wrong credentials? → Double-check you copied the whole config
