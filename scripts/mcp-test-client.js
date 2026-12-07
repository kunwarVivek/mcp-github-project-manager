#!/usr/bin/env node

/**
 * MCP Test Client - CLI tool for testing all MCP server tools
 *
 * This script provides a simple command-line interface to test all tools
 * provided by the MCP GitHub Project Manager server.
 *
 * Usage:
 *   node scripts/mcp-test-client.js [command] [options]
 *
 * Commands:
 *   list-tools          List all available tools
 *   test-tool <name>    Test a specific tool interactively
 *   test-all           Test all tools with sample data
 *   interactive        Interactive mode for testing tools
 *
 * Environment Variables:
 *   GITHUB_TOKEN       GitHub personal access token (required)
 *   GITHUB_OWNER       GitHub repository owner (required)
 *   GITHUB_REPO        GitHub repository name (required)
 *   MCP_SERVER_PATH    Path to the MCP server executable (optional)
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Configuration
const CONFIG = {
  serverPath: process.env.MCP_SERVER_PATH || join(__dirname, "../build/index.js"),
  githubToken: process.env.GITHUB_TOKEN,
  githubOwner: process.env.GITHUB_OWNER,
  githubRepo: process.env.GITHUB_REPO,
  timeout: 30000, // 30 seconds timeout for tool calls
};

// Colors for console output
const colors = {
  reset: "\x1b[0m",
  bright: "\x1b[1m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
};

function colorize(text, color) {
  return `${colors[color]}${text}${colors.reset}`;
}

// MCP Client class
class MCPTestClient {
  constructor() {
    this.serverProcess = null;
    this.requestId = 0;
    this.pendingRequests = new Map();
    this.tools = [];
  }

  async start() {
    console.log(colorize("🚀 Starting MCP GitHub Project Manager server...", "blue"));

    // Validate environment variables
    if (!CONFIG.githubToken || !CONFIG.githubOwner || !CONFIG.githubRepo) {
      throw new Error(
        "Missing required environment variables: GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO"
      );
    }

    // Start server process
    this.serverProcess = spawn("node", [CONFIG.serverPath], {
      env: {
        ...process.env,
        GITHUB_TOKEN: CONFIG.githubToken,
        GITHUB_OWNER: CONFIG.githubOwner,
        GITHUB_REPO: CONFIG.githubRepo,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    // Handle server output
    this.serverProcess.stderr.on("data", (data) => {
      const message = data.toString().trim();
      if (message) {
        console.log(colorize(`Server: ${message}`, "yellow"));
      }
    });

    // Handle server responses with proper buffering
    let responseBuffer = "";
    this.serverProcess.stdout.on("data", (data) => {
      responseBuffer += data.toString();

      // Process complete JSON messages
      const newlineIndex = responseBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = responseBuffer.slice(0, newlineIndex).trim();
        responseBuffer = responseBuffer.slice(newlineIndex + 1);

        if (line) {
          try {
            const response = JSON.parse(line);
            this.handleResponse(response);
          } catch {
            // Ignore non-JSON output
            console.log(colorize(`Non-JSON output: ${line.substring(0, 100)}...`, "yellow"));
          }
        }
      }
    });

    // Wait for server to initialize
    await new Promise((resolve) => setTimeout(resolve, 2000));

    // Initialize connection
    await this.sendRequest({
      jsonrpc: "2.0",
      id: this.getNextId(),
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: {
          name: "mcp-test-client",
          version: "1.0.0",
        },
      },
    });

    console.log(colorize("✅ MCP server started successfully", "green"));
  }

  async stop() {
    if (this.serverProcess) {
      this.serverProcess.kill();
      this.serverProcess = null;
      console.log(colorize("🛑 MCP server stopped", "yellow"));
    }
  }

  getNextId() {
    return ++this.requestId;
  }

  async sendRequest(request) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(request.id);
        reject(new Error(`Request timeout: ${request.method}`));
      }, CONFIG.timeout);

      this.pendingRequests.set(request.id, { resolve, reject, timeout });

      const message = `${JSON.stringify(request)}\n`;
      this.serverProcess.stdin.write(message);
    });
  }

  handleResponse(response) {
    if (response.id && this.pendingRequests.has(response.id)) {
      const { resolve, reject, timeout } = this.pendingRequests.get(response.id);
      clearTimeout(timeout);
      this.pendingRequests.delete(response.id);

      if (response.error) {
        reject(new Error(`${response.error.code}: ${response.error.message}`));
      } else {
        resolve(response.result);
      }
    }
  }

  async listTools() {
    const result = await this.sendRequest({
      jsonrpc: "2.0",
      id: this.getNextId(),
      method: "tools/list",
    });

    this.tools = result.tools || [];
    return this.tools;
  }

  async callTool(name, args = {}) {
    const result = await this.sendRequest({
      jsonrpc: "2.0",
      id: this.getNextId(),
      method: "tools/call",
      params: {
        name,
        arguments: args,
      },
    });
    // A tool that ran and failed answers { isError: true } with the reason in the text content.
    if (result?.isError) {
      const text = (result.content ?? []).map((part) => part.text ?? "").join(" ");
      throw new Error(text || `${name} failed`);
    }
    return result;
  }
}

// Sample calls, one per `tool.action`, in the server's call contract: every tool takes an
// `action` plus that action's own strict parameters (an unknown parameter is rejected).
// `discover_tools` has no actions and is keyed by its tool name alone.
function getSampleData() {
  const githubOwner = CONFIG.githubOwner;
  const inDays = (days) => new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
  const projectId = process.env.MCP_TEST_PROJECT_ID; // a PVT_… node id; enables the sprint samples

  const samples = {
    "system.health_check": {},
    discover_tools: {},

    "manage_project.list": { status: "active", limit: 10 },
    "manage_project.create": {
      title: "Test Project",
      description: "A test project created by the MCP test client",
      owner: githubOwner,
      visibility: "private",
    },

    "manage_milestones.create": {
      title: "Test Milestone",
      description: "A test milestone for validation",
      dueDate: inDays(30),
    },
    "manage_milestones.list": { status: "open", sort: "due_date", direction: "asc", limit: 10 },
    "manage_milestones.get_upcoming": { daysAhead: 30, limit: 5 },
    "manage_milestones.get_overdue": { limit: 5 },

    "manage_issues.create": {
      title: "Test Issue",
      description: "This is a test issue created by the MCP test client",
      labels: ["test", "mcp-client"],
    },
    "manage_issues.list": { status: "open", sort: "updated", direction: "desc", limit: 10 },

    "manage_labels.create": {
      name: "test-label",
      color: "0052cc",
      description: "A test label created by MCP test client",
    },
    "manage_labels.list": { limit: 20 },

    // Without apply the PRD tools only preview; nothing is written to GitHub.
    "ai_generate.draft_prd": {
      projectIdea:
        "A simple task management application with user authentication and real-time updates",
      projectName: "TaskMaster Pro",
      complexity: "medium",
      author: "test-user",
    },
    "ai_generate.add_feature": {
      featureIdea: "Real-time Chat System",
      description:
        "Add real-time messaging capabilities with text messages, file sharing and user presence indicators",
      requestedBy: "test-user",
      autoApprove: false,
      expandToTasks: true,
    },
    "ai_generate.analyze_complexity": {
      taskTitle: "Implement real-time notifications",
      taskDescription:
        "Build a WebSocket-based notification system with push notifications, email fallback and user preference management",
      currentEstimate: 16,
      teamExperience: "mixed",
      includeBreakdown: true,
      includeRisks: true,
      includeRecommendations: true,
    },
    "ai_generate.expand_task": {
      taskTitle: "User authentication system",
      taskDescription: "Implement login, registration, password reset and session management",
      currentComplexity: 8,
      maxSubtasks: 8,
      includeEstimates: true,
    },
    "ai_generate.get_next_task": {
      teamSkills: ["typescript", "react", "node.js"],
      maxComplexity: 8,
      excludeBlocked: true,
      limit: 3,
    },
    "ai_plan.generate_roadmap": {
      requirements: [
        { title: "Setup project structure", priority: "high", category: "foundation" },
        { title: "Implement authentication", priority: "high", category: "security" },
      ],
    },
  };

  if (projectId) {
    samples["manage_sprints.list"] = { projectId, status: "active" };
    samples["manage_sprints.create"] = {
      projectId,
      title: "Test Sprint",
      description: "A test sprint for validation",
      startDate: new Date().toISOString().slice(0, 10),
      endDate: inDays(14).slice(0, 10),
    };
  }

  // { "tool.action": args } -> [{ key, tool, args }] with `action` merged into the arguments.
  return Object.entries(samples).map(([key, args]) => {
    const [tool, action] = key.split(".");
    return { key, tool, args: action ? { action, ...args } : args };
  });
}

// Command handlers
async function listToolsCommand(client) {
  console.log(colorize("\n📋 Available Tools:", "cyan"));
  console.log(colorize("=".repeat(50), "cyan"));

  const tools = await client.listTools();

  if (tools.length === 0) {
    console.log(colorize("No tools available", "yellow"));
    return;
  }

  // Group tools by what they are for
  const categories = {
    "GitHub Project Management": [],
    "Agent Orchestration": [],
    "AI Planning & Analysis": [],
    "Analytics & Server": [],
  };

  tools.forEach((tool) => {
    if (tool.name.startsWith("agent_")) {
      categories["Agent Orchestration"].push(tool);
    } else if (tool.name.startsWith("ai_")) {
      categories["AI Planning & Analysis"].push(tool);
    } else if (tool.name.startsWith("manage_")) {
      categories["GitHub Project Management"].push(tool);
    } else {
      categories["Analytics & Server"].push(tool);
    }
  });

  Object.entries(categories).forEach(([category, categoryTools]) => {
    if (categoryTools.length > 0) {
      console.log(colorize(`\n${category}:`, "magenta"));
      categoryTools.forEach((tool) => {
        console.log(`  ${colorize(tool.name, "green")} - ${tool.description}`);
      });
    }
  });

  console.log(colorize(`\nTotal: ${tools.length} tools`, "blue"));
}

async function testToolCommand(client, toolName) {
  console.log(colorize(`\n🔧 Testing tool: ${toolName}`, "cyan"));
  console.log(colorize("=".repeat(50), "cyan"));

  const tools = await client.listTools();
  const tool = tools.find((t) => t.name === toolName);

  if (!tool) {
    console.log(colorize(`❌ Tool '${toolName}' not found`, "red"));
    return;
  }

  console.log(colorize(`Description: ${tool.description}`, "blue"));

  // Samples are keyed "tool.action"; "test manage_issues" runs every sample of the tool and
  // "test manage_issues.list" just that action.
  const samples = getSampleData().filter(
    (sample) => sample.key === toolName || sample.tool === toolName
  );

  if (samples.length === 0) {
    console.log(colorize("\n⚠️  No sample data available for this tool", "yellow"));
    console.log(colorize("Tool schema:", "blue"));
    if (tool.inputSchema) {
      console.log(JSON.stringify(tool.inputSchema, null, 2));
    }
    return;
  }

  for (const sample of samples) {
    console.log(colorize(`\n📝 ${sample.key} with sample data:`, "yellow"));
    console.log(JSON.stringify(sample.args, null, 2));

    try {
      const result = await client.callTool(sample.tool, sample.args);
      console.log(colorize("\n✅ Executed successfully:", "green"));
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      console.log(colorize(`\n❌ Execution failed: ${error.message}`, "red"));
    }
  }
}

async function testAllCommand(client) {
  console.log(colorize("\n🧪 Testing All Tools", "cyan"));
  console.log(colorize("=".repeat(50), "cyan"));

  const tools = await client.listTools();
  const results = {
    passed: [],
    failed: [],
    skipped: [],
  };

  const samples = getSampleData();
  const served = new Set(tools.map((tool) => tool.name));

  for (const tool of tools) {
    if (!samples.some((sample) => sample.tool === tool.name)) {
      console.log(colorize(`⏭️  Skipping ${tool.name} (no sample data)`, "yellow"));
      results.skipped.push(tool.name);
    }
  }

  for (const sample of samples) {
    if (!served.has(sample.tool)) {
      console.log(colorize(`⏭️  Skipping ${sample.key} (tool not served)`, "yellow"));
      results.skipped.push(sample.key);
      continue;
    }

    console.log(colorize(`\n🔧 Testing ${sample.key}...`, "blue"));

    try {
      await client.callTool(sample.tool, sample.args);
      console.log(colorize(`✅ ${sample.key} - PASSED`, "green"));
      results.passed.push(sample.key);
    } catch (error) {
      console.log(colorize(`❌ ${sample.key} - FAILED: ${error.message}`, "red"));
      results.failed.push({ name: sample.key, error: error.message });
    }

    // Small delay between tests
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  // Print summary
  console.log(colorize("\n📊 Test Summary", "cyan"));
  console.log(colorize("=".repeat(50), "cyan"));
  console.log(colorize(`✅ Passed: ${results.passed.length}`, "green"));
  console.log(colorize(`❌ Failed: ${results.failed.length}`, "red"));
  console.log(colorize(`⏭️  Skipped: ${results.skipped.length}`, "yellow"));

  if (results.failed.length > 0) {
    console.log(colorize("\nFailed Tests:", "red"));
    results.failed.forEach((failure) => {
      console.log(`  - ${failure.name}: ${failure.error}`);
    });
  }

  if (results.skipped.length > 0) {
    console.log(colorize("\nSkipped Tests (no sample data):", "yellow"));
    results.skipped.forEach((name) => {
      console.log(`  - ${name}`);
    });
  }
}

async function interactiveMode(client) {
  console.log(colorize("\n🎮 Interactive Mode", "cyan"));
  console.log(colorize("=".repeat(50), "cyan"));
  console.log('Type "help" for available commands, "exit" to quit');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const tools = await client.listTools();

  while (true) {
    const input = await new Promise((resolve) => {
      rl.question(colorize("\n> ", "cyan"), resolve);
    });

    const [command, ...args] = input.trim().split(" ");

    switch (command.toLowerCase()) {
      case "help":
        console.log(colorize("\nAvailable commands:", "blue"));
        console.log("  help                 - Show this help message");
        console.log("  list                 - List all available tools");
        console.log("  test <tool[.action]> - Run the sample call(s) of a tool or action");
        console.log("  call <tool-name>     - Call a tool with custom arguments");
        console.log("  schema <tool-name>   - Show tool schema");
        console.log("  exit                 - Exit interactive mode");
        break;

      case "list":
        tools.forEach((tool) => {
          console.log(`  ${colorize(tool.name, "green")} - ${tool.description}`);
        });
        break;

      case "test":
        if (args.length === 0) {
          console.log(colorize("Usage: test <tool-name>", "yellow"));
          break;
        }
        await testToolCommand(client, args[0]);
        break;

      case "call":
        if (args.length === 0) {
          console.log(colorize("Usage: call <tool-name>", "yellow"));
          break;
        }
        await callToolInteractive(client, args[0], rl);
        break;

      case "schema": {
        if (args.length === 0) {
          console.log(colorize("Usage: schema <tool-name>", "yellow"));
          break;
        }
        const tool = tools.find((t) => t.name === args[0]);
        if (tool) {
          console.log(JSON.stringify(tool.inputSchema, null, 2));
        } else {
          console.log(colorize(`Tool '${args[0]}' not found`, "red"));
        }
        break;
      }

      case "exit":
        rl.close();
        return;

      default:
        if (command) {
          console.log(colorize(`Unknown command: ${command}`, "red"));
          console.log('Type "help" for available commands');
        }
    }
  }
}

async function callToolInteractive(client, toolName, rl) {
  const tools = await client.listTools();
  const tool = tools.find((t) => t.name === toolName);

  if (!tool) {
    console.log(colorize(`Tool '${toolName}' not found`, "red"));
    return;
  }

  console.log(colorize(`\nCalling tool: ${toolName}`, "blue"));
  console.log(
    'Enter arguments as JSON, including "action" (e.g. {"action":"list"}); Enter alone sends {}:'
  );

  const argsInput = await new Promise((resolve) => {
    rl.question("Arguments: ", resolve);
  });

  let args = {};
  if (argsInput.trim()) {
    try {
      args = JSON.parse(argsInput);
    } catch (error) {
      console.log(colorize(`Invalid JSON: ${error.message}`, "red"));
      return;
    }
  }

  try {
    const result = await client.callTool(toolName, args);
    console.log(colorize("\n✅ Result:", "green"));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.log(colorize(`\n❌ Error: ${error.message}`, "red"));
  }
}

// Main function
async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  // Show help if no command provided
  if (!command || command === "help" || command === "--help" || command === "-h") {
    showHelp();
    return;
  }

  // Validate environment variables
  if (!CONFIG.githubToken || !CONFIG.githubOwner || !CONFIG.githubRepo) {
    console.log(colorize("❌ Error: Missing required environment variables", "red"));
    console.log("Please set the following environment variables:");
    console.log("  GITHUB_TOKEN  - Your GitHub personal access token");
    console.log("  GITHUB_OWNER  - GitHub repository owner");
    console.log("  GITHUB_REPO   - GitHub repository name");
    console.log("\nExample:");
    console.log("  export GITHUB_TOKEN=ghp_xxxxxxxxxxxx");
    console.log("  export GITHUB_OWNER=myusername");
    console.log("  export GITHUB_REPO=myrepo");
    process.exit(1);
  }

  const client = new MCPTestClient();

  try {
    await client.start();

    switch (command) {
      case "list-tools":
        await listToolsCommand(client);
        break;

      case "test-tool":
        if (args.length < 2) {
          console.log(colorize("❌ Error: Tool name required", "red"));
          console.log("Usage: node scripts/mcp-test-client.js test-tool <tool-name>");
          process.exit(1);
        }
        await testToolCommand(client, args[1]);
        break;

      case "test-all":
        await testAllCommand(client);
        break;

      case "interactive":
        await interactiveMode(client);
        break;

      default:
        console.log(colorize(`❌ Unknown command: ${command}`, "red"));
        showHelp();
        process.exit(1);
    }
  } catch (error) {
    console.log(colorize(`❌ Fatal error: ${error.message}`, "red"));
    process.exit(1);
  } finally {
    await client.stop();
  }
}

function showHelp() {
  console.log(
    colorize("MCP Test Client - CLI tool for testing MCP GitHub Project Manager", "cyan")
  );
  console.log(colorize("=".repeat(70), "cyan"));
  console.log("\nUsage:");
  console.log("  node scripts/mcp-test-client.js <command> [options]");
  console.log("\nCommands:");
  console.log(
    `${colorize("  list-tools", "green")}          List all available tools with descriptions`
  );
  console.log(
    `${colorize("  test-tool <name>", "green")}    Test a specific tool with sample data`
  );
  console.log(`${colorize("  test-all", "green")}            Test all tools with sample data`);
  console.log(
    `${colorize("  interactive", "green")}         Enter interactive mode for manual testing`
  );
  console.log(`${colorize("  help", "green")}               Show this help message`);
  console.log("\nEnvironment Variables (Required):");
  console.log("  GITHUB_TOKEN       GitHub personal access token");
  console.log("  GITHUB_OWNER       GitHub repository owner");
  console.log("  GITHUB_REPO        GitHub repository name");
  console.log("\nOptional Environment Variables:");
  console.log("  MCP_SERVER_PATH    Path to MCP server executable (default: ../build/index.js)");
  console.log("\nExamples:");
  console.log("  # List all available tools");
  console.log("  node scripts/mcp-test-client.js list-tools");
  console.log("");
  console.log("  # Test a specific tool");
  console.log("  node scripts/mcp-test-client.js test-tool create_project");
  console.log("");
  console.log("  # Test all tools");
  console.log("  node scripts/mcp-test-client.js test-all");
  console.log("");
  console.log("  # Interactive mode");
  console.log("  node scripts/mcp-test-client.js interactive");
}

// Handle process termination gracefully
process.on("SIGINT", () => {
  console.log(colorize("\n\n👋 Goodbye!", "yellow"));
  process.exit(0);
});

process.on("SIGTERM", () => {
  console.log(colorize("\n\n👋 Goodbye!", "yellow"));
  process.exit(0);
});

// Run the main function
main().catch((error) => {
  console.log(colorize(`❌ Unhandled error: ${error.message}`, "red"));
  console.error(error.stack);
  process.exit(1);
});
