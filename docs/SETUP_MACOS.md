# InfiniteContext: macOS Setup Guide

This comprehensive guide will walk you through setting up InfiniteContext on macOS, covering everything from prerequisites to advanced configurations.

## Prerequisites

1. **macOS Requirements**
   - A macOS version that your Node.js version supports
   - 1GB of free disk space
   - Xcode Command Line Tools (`xcode-select --install`), only to compile the
     optional HNSW index. Without them, searches are exact.

2. **Required Software**
   - Node.js 20 or newer, with the npm that comes with it
   - Git

3. **API Keys**
   - OpenAI API key (for embeddings and summarization)
   - Google API credentials (optional, for Google Drive integration)

## Installation Steps

### Step 1: Install Node.js and npm

If you don't have Node.js installed:

```bash
# Using Homebrew (recommended)
brew install node

# Verify installation
node --version  # Should be v20 or newer
```

If you prefer to manage multiple Node.js versions:

```bash
# Install nvm first: https://github.com/nvm-sh/nvm#installing-and-updating
nvm install 22
nvm use 22
```

### Step 2: Clone the Repository

```bash
# Clone the repository
git clone https://github.com/OtotaO/InfiniteContext.git
cd InfiniteContext

# Install dependencies
npm install
```

### Step 3: Configure Environment Variables

Create a `.env` file in the project root:

```bash
touch .env
chmod 600 .env
```

Add your API key and configuration:

```
# OpenAI API key (for embeddings and summarization)
OPENAI_API_KEY=your_openai_api_key_here

# Where the command line keeps its data (optional, default ~/.infinite-context)
STORAGE_BASE_PATH=~/infinite-context-data

# Google Drive integration (optional, read by your own code: see below)
GOOGLE_CLIENT_ID=your_google_client_id
GOOGLE_CLIENT_SECRET=your_google_client_secret
GOOGLE_REDIRECT_URI=http://localhost:3000/oauth2callback
GOOGLE_REFRESH_TOKEN=your_google_refresh_token
```

The command line and the examples read this file from the current directory. The
library itself reads no environment variables: a program that uses it passes its
settings to the constructor. [LLAMAFILE.md](LLAMAFILE.md#configuration) lists
every variable of the command line.

### Step 4: Build the Project

```bash
# Build the TypeScript code
npm run build
```

### Step 5: Run the Tests

```bash
# Run tests to ensure everything is working
npm test
```

Without the Xcode Command Line Tools, the tests of the HNSW index are skipped.

## Basic Usage

### Running the Command Line

```bash
npm start -- store "The meeting moved to Tuesday." --bucket work
npm start -- retrieve "When is the meeting?" --min-score 0.3
npm start -- --help
```

See [LLAMAFILE.md](LLAMAFILE.md#command-line) for all commands, and for building
a single executable file.

### Running the Examples

The examples call the OpenAI API and need `OPENAI_API_KEY`. Each compiles first,
and keeps its data in its own directory in your home directory.

```bash
npm run example:basic
npm run example:categorization
npm run example:advanced
```

### Using as a Library

Create a new file `my-app.js`:

```javascript
import 'dotenv/config'; // Loads .env
import { InfiniteContext, OpenAI } from './dist/index.js';

async function main() {
  // Create OpenAI client
  const openai = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY
  });

  // Initialize InfiniteContext
  const context = new InfiniteContext({
    openai,
    embeddingModel: 'text-embedding-3-small'
  });

  await context.initialize({
    initializeCategorizer: true
  });

  // Store some content
  const chunkId = await context.storePromptAndOutput(
    'What is InfiniteContext?',
    'InfiniteContext is an extensible memory architecture for AI systems.'
  );

  console.log(`Stored chunk with ID: ${chunkId}`);

  // Write everything to disk before the program ends
  await context.shutdown();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
```

Run your application:

```bash
node my-app.js
```

## Advanced Configuration

### Google Drive Integration

To set up Google Drive integration:

1. Create a Google Cloud project at https://console.cloud.google.com/
2. Enable the Google Drive API
3. Create OAuth 2.0 credentials for a web application, with
   `http://localhost:3000/oauth2callback` as an authorized redirect URI, and add
   them to your `.env` file
4. Run the authorization flow to get a refresh token:

```bash
# Create a script to get the refresh token
cat > get-google-token.js << 'EOF'
import 'dotenv/config';
import { randomUUID } from 'crypto';
import http from 'http';
import { google } from 'googleapis';

const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI } = process.env;
const client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);
const state = randomUUID();

const server = http.createServer(async (req, res) => {
  const { searchParams } = new URL(req.url, GOOGLE_REDIRECT_URI);
  if (searchParams.get('state') !== state) {
    res.writeHead(400).end('Unexpected request.');
    return;
  }
  try {
    const { tokens } = await client.getToken(searchParams.get('code') ?? '');
    res.end('Done. You can close this window.');
    console.log('Refresh token:', tokens.refresh_token);
  } catch (error) {
    res.writeHead(500).end('Authorization failed. See the terminal.');
    console.error('Authorization failed:', error.message);
    process.exitCode = 1;
  }
  server.close();
});

server.listen(new URL(GOOGLE_REDIRECT_URI).port, 'localhost', () => {
  console.log('Open this address in your browser:');
  console.log(client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: ['https://www.googleapis.com/auth/drive.file'],
    state,
  }));
});
EOF

node get-google-token.js
```

5. Add the refresh token to your `.env` file, and delete the script. Anyone who
   has the token can use the access you granted: keep it private.
6. Pass the credentials when you initialize the library:

```javascript
await context.initialize({
  addGoogleDrive: true,
  googleDriveCredentials: {
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    redirectUri: process.env.GOOGLE_REDIRECT_URI,
    refreshToken: process.env.GOOGLE_REFRESH_TOKEN
  }
});
```

The Google Drive client, `googleapis`, is an optional dependency. It is installed
unless you use `npm install --omit=optional`.

### Custom Storage Location

By default, InfiniteContext stores data in `~/.infinite-context`. For the command
line, set `STORAGE_BASE_PATH` or pass `--base-path`. In your own code:

```javascript
const context = new InfiniteContext({
  basePath: '/Users/yourusername/Documents/infinite-context-data',
  // other options...
});
```

### Memory Monitoring

Enable memory monitoring to get alerts when storage thresholds are reached:

```javascript
await context.initialize({
  enableMemoryMonitoring: true,
  memoryMonitoringConfig: {
    bucketSizeThresholdMB: 100,
    providerCapacityThresholdPercent: 80,
    monitoringIntervalMs: 60000 // Check every minute
  }
});

// Add a custom alert handler
context.addMemoryAlertHandler((alert) => {
  console.log(`ALERT: ${alert.message}`);
  // Send notification, email, etc.
});
```

### Categorization System

Enable the automatic categorization system:

```javascript
const context = new InfiniteContext({
  openai,
  categorizerOptions: {
    cacheSize: 1000,
    enableLearning: true
  }
});

await context.initialize({
  initializeCategorizer: true
});

// Store a prompt and output with automatic categorization
const chunkId = await context.storePromptAndOutput(
  'Explain how JavaScript promises work.',
  'JavaScript promises are objects that represent...'
);
```

## Troubleshooting

### Common Issues

1. **Errors about a missing embedding function or API key**
   - Make sure you've provided a valid OpenAI API key
   - Check that the embedding model is available in your OpenAI account

2. **"Error: EACCES: permission denied"**
   - The data directory must belong to you: files in it are readable by their
     owner only. Do not run InfiniteContext with `sudo`, which would leave files
     behind that belong to root

3. **"Error: Cannot find module"**
   - Ensure you've run `npm install` and `npm run build`
   - Check import paths in your code

## Maintenance

### Backups

Create regular backups of your data, on the command line:

```bash
npm start -- backup --output ~/infinite-context-backups --max-backups 5
npm start -- backups --from ~/infinite-context-backups
```

or in your own code:

```javascript
const backup = await context.createBackup({
  backupPath: '/Users/yourusername/infinite-context-backups',
  maxBackups: 5
});

console.log(`Backup created: ${backup.id}`);
```

### Updates

Keep the library updated:

```bash
# Pull latest changes
git pull

# Install the dependency versions that belong to it
npm ci

# Rebuild
npm run build
```

## Next Steps

1. Explore the [documentation](../docs/) for detailed API references
2. Check out the [examples](../examples/) for more usage patterns
3. Read the [architecture document](ARCHITECTURE.md) to understand the system design
4. Learn about the [categorization system](CATEGORIZATION.md) for automatic organization
