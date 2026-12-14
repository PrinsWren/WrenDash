// Time-anchored sample data so Calendar (Day/Week/Month), Tasks, Mail & Keep look realistic right now

function dateStrOffset(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isoAt(daysOffset, hour, min = 0) {
  const d = new Date();
  d.setDate(d.getDate() + daysOffset);
  d.setHours(hour, min, 0, 0);
  return d.toISOString();
}

export function createDemoData() {
  const now = new Date();
  const curHour = Math.max(8, Math.min(20, now.getHours()));

  return {
    calendar: [
      {
        id: 'demo-ev-allday',
        summary: 'Sprint 14 Launch Week',
        start: { date: dateStrOffset(0) },
        end: { date: dateStrOffset(1) },
        colorHex: '#10b981',
        description: 'Key milestone week for launching the Daily Hub dashboard.',
      },
      {
        id: 'demo-ev-1',
        summary: 'Morning Standup',
        start: { dateTime: isoAt(0, 9, 30) },
        end: { dateTime: isoAt(0, 10, 0) },
        hangoutLink: 'https://meet.google.com/abc-defg-hij',
        location: 'Google Meet',
        colorHex: '#38bdf8',
      },
      {
        id: 'demo-ev-2',
        summary: 'Deep Work: Calendar & Dashboard UI',
        start: { dateTime: isoAt(0, 11, 0) },
        end: { dateTime: isoAt(0, 13, 0) },
        location: 'Focus block',
        colorHex: '#818cf8',
        description: 'Build interactive Day/Week/Month views and Keep notes window.',
      },
      {
        id: 'demo-ev-3',
        summary: 'Product & Design Sync',
        start: { dateTime: isoAt(0, curHour, 0) },
        end: { dateTime: isoAt(0, curHour, 45) },
        hangoutLink: 'https://meet.google.com/xyz-uvwx-yzq',
        location: 'Google Meet',
        colorHex: '#38bdf8',
      },
      {
        id: 'demo-ev-4',
        summary: 'Gym / Run',
        start: { dateTime: isoAt(0, 19, 0) },
        end: { dateTime: isoAt(0, 20, 0) },
        location: 'Local Park',
        colorHex: '#f59e0b',
      },
      {
        id: 'demo-ev-5',
        summary: 'Weekly Planning & Backlog Review',
        start: { dateTime: isoAt(1, 10, 0) },
        end: { dateTime: isoAt(1, 11, 0) },
        hangoutLink: 'https://meet.google.com/plan-week-123',
        location: 'Google Meet',
        colorHex: '#38bdf8',
      },
      {
        id: 'demo-ev-6',
        summary: 'Coffee with Sam',
        start: { dateTime: isoAt(1, 15, 0) },
        end: { dateTime: isoAt(1, 15, 45) },
        location: 'Corner Roasters',
        colorHex: '#10b981',
      },
      {
        id: 'demo-ev-7',
        summary: 'Dentist Appointment',
        start: { dateTime: isoAt(2, 14, 0) },
        end: { dateTime: isoAt(2, 15, 0) },
        location: 'Downtown Dental',
        colorHex: '#f43f5e',
      },
      {
        id: 'demo-ev-8',
        summary: 'Architecture Review',
        start: { dateTime: isoAt(3, 11, 0) },
        end: { dateTime: isoAt(3, 12, 30) },
        location: 'Room 4B / Meet',
        colorHex: '#a855f7',
      },
      {
        id: 'demo-ev-9',
        summary: 'Team Demo & Retro',
        start: { dateTime: isoAt(4, 16, 0) },
        end: { dateTime: isoAt(4, 17, 0) },
        hangoutLink: 'https://meet.google.com/demo-retro-99',
        location: 'Google Meet',
        colorHex: '#38bdf8',
      },
      {
        id: 'demo-ev-prev',
        summary: 'Weekend Grocery Run',
        start: { dateTime: isoAt(-1, 11, 0) },
        end: { dateTime: isoAt(-1, 12, 0) },
        colorHex: '#f59e0b',
      },
    ],

    taskLists: [
      { id: 'demo-list-1', title: 'My Tasks' },
      { id: 'demo-list-2', title: 'Work' },
    ],

    tasksByList: {
      'demo-list-1': [
        {
          id: 't1',
          title: 'Add Google OAuth Client ID in Settings',
          notes: 'Authorize your GitHub Pages origin',
          status: 'needsAction',
          due: `${dateStrOffset(0)}T00:00:00.000Z`,
        },
        {
          id: 't2',
          title: 'Connect Spotify Client ID for live controls',
          status: 'needsAction',
          due: `${dateStrOffset(0)}T00:00:00.000Z`,
        },
        {
          id: 't3',
          title: 'Pick up groceries on the way home',
          notes: 'Oat milk, espresso beans, sourdough',
          status: 'needsAction',
          due: `${dateStrOffset(1)}T00:00:00.000Z`,
        },
        {
          id: 't4',
          title: 'Book train tickets for next week',
          status: 'needsAction',
          due: `${dateStrOffset(3)}T00:00:00.000Z`,
        },
        {
          id: 't5',
          title: 'Check domain renewal settings',
          status: 'completed',
        },
      ],
      'demo-list-2': [
        {
          id: 'w1',
          title: 'Finalize Q4 roadmap slides',
          status: 'needsAction',
          due: `${dateStrOffset(2)}T00:00:00.000Z`,
        },
        {
          id: 'w2',
          title: 'Share API migration notes with team',
          status: 'needsAction',
        },
      ],
    },

    mail: [
      {
        id: 'm1',
        category: 'primary',
        folder: 'inbox',
        from: 'Sam Rivera',
        fromEmail: 'sam.rivera@example.com',
        subject: 'Re: Coffee tomorrow at Corner Roasters?',
        snippet: 'Sounds great — see you at 3pm! Bringing the prototype sketches too.',
        body: 'Hey!\n\nSounds great — see you at Corner Roasters tomorrow at 3:00 PM.\nI will bring the latest prototype sketches and we can walk through the calendar flow together.\n\nBest,\nSam',
        date: new Date(Date.now() - 18 * 60000).toISOString(),
        unread: true,
        starred: true,
      },
      {
        id: 'm2',
        category: 'primary',
        folder: 'inbox',
        from: 'Maya Chen',
        fromEmail: 'maya.chen@example.com',
        subject: 'Weekend hike route & carpool',
        snippet: 'Sharing the trailhead pin for Saturday morning — let me know if 8am works.',
        body: 'Hi!\n\nSharing the trailhead pin for Saturday morning. Let me know if leaving at 8:00 AM works for you and I can drive.\n\nCheers,\nMaya',
        date: new Date(Date.now() - 75 * 60000).toISOString(),
        unread: true,
        starred: false,
      },
      {
        id: 'm3',
        category: 'primary',
        folder: 'inbox',
        from: 'Alex Mercer',
        fromEmail: 'alex@company.com',
        subject: 'Q4 Roadmap notes before Thursday',
        snippet: 'Attached the updated timeline — take a look at slides 4 and 7 when you have a minute.',
        body: 'Hey,\n\nAttached the updated Q4 timeline ahead of Thursday’s review. Take a look at slides 4 and 7 when you have a minute and drop comments directly in the deck.\n\nThanks,\nAlex',
        date: new Date(Date.now() - 230 * 60000).toISOString(),
        unread: false,
        starred: true,
      },
      {
        id: 'm4',
        category: 'promotions',
        folder: 'inbox',
        from: 'Spotify',
        subject: 'Your Discover Weekly is ready',
        snippet: '30 fresh tracks picked for your focus sessions this week.',
        body: 'Your weekly mixtape of fresh music is ready to play. Open Spotify or pick Discover Weekly from your top-right playlist dropdown!',
        date: new Date(Date.now() - 95 * 60000).toISOString(),
        unread: true,
        starred: false,
      },
      {
        id: 'm5',
        category: 'promotions',
        folder: 'inbox',
        from: 'Figma',
        subject: 'New UI kits & icons for your next project',
        snippet: 'Explore community templates, design systems, and icon libraries.',
        body: 'Check out the latest community UI kits and icon libraries featured this week on Figma Community.',
        date: new Date(Date.now() - 420 * 60000).toISOString(),
        unread: false,
        starred: false,
      },
      {
        id: 'm6',
        category: 'social',
        folder: 'inbox',
        from: 'GitHub',
        subject: 'jordan-dev starred your repository daily-dashboard',
        snippet: 'jordan-dev starred daily-dashboard and followed your profile.',
        body: 'jordan-dev just starred your repository daily-dashboard on GitHub.',
        date: new Date(Date.now() - 48 * 60000).toISOString(),
        unread: true,
        starred: false,
      },
      {
        id: 'm7',
        category: 'social',
        folder: 'inbox',
        from: 'LinkedIn',
        subject: '2 new connection requests',
        snippet: 'See who wants to connect with you this week.',
        body: 'You have 2 pending invitations on LinkedIn.',
        date: new Date(Date.now() - 310 * 60000).toISOString(),
        unread: false,
        starred: false,
      },
      {
        id: 'm8',
        category: 'updates',
        folder: 'inbox',
        from: 'GitHub Actions',
        subject: '[daily-dashboard] Pages deployment succeeded',
        snippet: 'Your GitHub Pages site is live! Workflow completed in 22s.',
        body: 'Build and deploy to GitHub Pages succeeded.\nBranch: main\nDuration: 22s\nStatus: Live.',
        date: new Date(Date.now() - 12 * 60000).toISOString(),
        unread: true,
        starred: false,
      },
      {
        id: 'm9',
        category: 'updates',
        folder: 'inbox',
        from: 'Google Cloud',
        subject: 'OAuth 2.0 Web Client ready for testing',
        snippet: 'Your OAuth consent screen is configured for Calendar, Tasks, Keep & Gmail.',
        body: 'Your Google Cloud OAuth 2.0 client is active in Testing mode. Add your email under Test users and paste the Client ID in Daily Hub Settings.',
        date: new Date(Date.now() - 190 * 60000).toISOString(),
        unread: true,
        starred: false,
      },
      {
        id: 'm10',
        category: 'primary',
        folder: 'sent',
        from: 'Me',
        fromEmail: 'me@gmail.com',
        subject: 'Re: Sprint 14 notes',
        snippet: 'Sent over the latest updates — everything is on track for Friday.',
        body: 'Hi team,\n\nSent over the latest updates — everything is on track for Friday’s launch.\n\nBest!',
        date: new Date(Date.now() - 500 * 60000).toISOString(),
        unread: false,
        starred: false,
      },
    ],

    keep: [
      {
        id: 'k1',
        title: 'Today’s Focus',
        body: '1. Review full calendar week\n2. Check off top tasks\n3. Push dashboard to GitHub Pages',
        tint: 'amber',
        pinned: true,
        labels: ['Daily'],
      },
      {
        id: 'k2',
        title: 'Groceries',
        checklist: [
          { text: 'Espresso beans', checked: true },
          { text: 'Sourdough loaf', checked: false },
          { text: 'Spinach & berries', checked: false },
          { text: 'Oat milk', checked: false },
        ],
        tint: 'teal',
        pinned: true,
        labels: ['Home'],
      },
      {
        id: 'k3',
        title: 'Quick Shortcuts',
        body: '• Click any calendar slot to add an event or task\n• Press n to create new\n• Press / to search everything',
        tint: 'blue',
        pinned: false,
        labels: ['Tips'],
      },
      {
        id: 'k4',
        title: 'Reading List',
        body: '• Designing Data-Intensive Applications\n• The Design of Everyday Things',
        tint: 'purple',
        pinned: false,
        labels: ['Books'],
      },
    ],
  };
}
