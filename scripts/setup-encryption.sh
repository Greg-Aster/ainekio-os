#!/bin/bash
#
# MetaHuman OS - Encryption Setup Script
#
# This script configures the system to allow MetaHuman OS to manage
# LUKS encrypted profiles without password prompts.
#
# Run with: sudo ./scripts/setup-encryption.sh [--user <username>]
#
# What it does:
#   1. Installs polkit policy (defines allowed actions)
#   2. Installs polkit rules (enables passwordless operation)
#   3. Installs helper script (validates and executes commands)
#   4. Creates 'metahuman' group
#   5. Adds the target non-root user to the group
#
# After running this script, log out and back in for the group
# membership to take effect.
#

set -euo pipefail

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

usage() {
    echo "Usage: sudo $0 [--user <username>]"
    echo ""
    echo "Options:"
    echo "  --user <username>   Target non-root user to add to the 'metahuman' group"
    echo "  -h, --help          Show this help message"
}

TARGET_USER=""

while [ $# -gt 0 ]; do
    case "$1" in
        --user)
            if [ $# -lt 2 ] || [ -z "${2:-}" ] || [[ "$2" == -* ]]; then
                echo -e "${RED}Error: --user requires a username${NC}" >&2
                usage >&2
                exit 1
            fi
            TARGET_USER="$2"
            shift 2
            ;;
        --user=*)
            TARGET_USER="${1#*=}"
            if [ -z "$TARGET_USER" ] || [[ "$TARGET_USER" == -* ]]; then
                echo -e "${RED}Error: --user requires a username${NC}" >&2
                usage >&2
                exit 1
            fi
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo -e "${RED}Error: Unknown option: $1${NC}" >&2
            usage >&2
            exit 1
            ;;
    esac
done

# Check if running as root
if [ "$EUID" -ne 0 ]; then
    echo -e "${RED}Error: This script must be run with sudo${NC}" >&2
    usage >&2
    exit 1
fi

# Resolve target non-root user
ACTUAL_USER=""
if [ -n "$TARGET_USER" ]; then
    ACTUAL_USER="$TARGET_USER"
elif [ -n "${SUDO_USER:-}" ]; then
    ACTUAL_USER="$SUDO_USER"
else
    LOGIN_USER="$(logname 2>/dev/null || true)"
    if [ -n "$LOGIN_USER" ] && [ "$LOGIN_USER" != "root" ]; then
        ACTUAL_USER="$LOGIN_USER"
    fi
fi

if [ -z "$ACTUAL_USER" ] || [ "$ACTUAL_USER" = "root" ]; then
    echo -e "${RED}Error: Refusing to add 'root' or an empty user to the 'metahuman' group.${NC}" >&2
    echo "Please specify the target non-root user explicitly:" >&2
    echo "  sudo $0 --user <username>" >&2
    exit 1
fi

if [[ "$ACTUAL_USER" == -* ]] || ! ACTUAL_UID="$(id -u -- "$ACTUAL_USER" 2>/dev/null)"; then
    echo -e "${RED}Error: User '$ACTUAL_USER' does not exist on this system.${NC}" >&2
    exit 1
fi

if [ "$ACTUAL_UID" -eq 0 ]; then
    echo -e "${RED}Error: Refusing to configure UID 0 user '$ACTUAL_USER'. Specify a non-root user with --user <username>.${NC}" >&2
    exit 1
fi

# Atomically install a root-owned file without following symlinks or preserving non-root inodes
safe_install_file() {
    local src="$1"
    local dest_dir="$2"
    local dest_name="$3"
    local mode="$4"
    local dest="$dest_dir/$dest_name"

    if [ ! -f "$src" ] || [ -L "$src" ]; then
        echo -e "${RED}Error: Source file missing or is a symlink: $src${NC}" >&2
        exit 1
    fi

    if [ -L "$dest_dir" ]; then
        echo -e "${RED}Error: Target directory must not be a symlink: $dest_dir${NC}" >&2
        exit 1
    fi

    if [ ! -e "$dest_dir" ]; then
        install -d -o root -g root -m 0755 -- "$dest_dir"
    elif [ ! -d "$dest_dir" ] || [ "$(stat -c '%u' -- "$dest_dir")" -ne 0 ]; then
        echo -e "${RED}Error: Target directory must be a root-owned directory: $dest_dir${NC}" >&2
        exit 1
    fi

    if [ -L "$dest" ]; then
        echo -e "${YELLOW}Removing existing symlink at $dest${NC}"
        rm -f -- "$dest"
    elif [ -e "$dest" ]; then
        if [ ! -f "$dest" ] || [ "$(stat -c '%u' -- "$dest")" -ne 0 ]; then
            echo -e "${YELLOW}Removing existing non-root or non-regular destination at $dest${NC}"
            rm -f -- "$dest"
        fi
    fi

    local tmp_dest
    tmp_dest="$(mktemp -- "$dest_dir/.${dest_name}.XXXXXX")"
    if ! install -o root -g root -m "$mode" -- "$src" "$tmp_dest"; then
        rm -f -- "$tmp_dest"
        exit 1
    fi
    if ! mv -f -- "$tmp_dest" "$dest"; then
        rm -f -- "$tmp_dest"
        exit 1
    fi
}

# Get script directory
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
POLKIT_DIR="$SCRIPT_DIR/polkit"

echo "=============================================="
echo "  MetaHuman OS - Encryption Setup"
echo "=============================================="
echo ""

# Check for required files
if [ ! -d "$POLKIT_DIR" ] || [ -L "$POLKIT_DIR" ]; then
    echo -e "${RED}Error: polkit directory not found or is a symlink at $POLKIT_DIR${NC}" >&2
    exit 1
fi

# Check if polkit is installed
if ! command -v pkexec &> /dev/null; then
    echo -e "${YELLOW}Warning: polkit (pkexec) not found${NC}"
    echo "Installing polkit..."
    if command -v apt-get &> /dev/null; then
        apt-get update
        if apt-cache show polkitd >/dev/null 2>&1 && apt-cache show pkexec >/dev/null 2>&1; then
            apt-get install -y polkitd pkexec
        else
            apt-get install -y policykit-1
        fi
    elif command -v dnf &> /dev/null; then
        dnf install -y polkit
    elif command -v pacman &> /dev/null; then
        pacman -S --noconfirm polkit
    else
        echo -e "${RED}Error: Could not install polkit. Please install it manually.${NC}" >&2
        exit 1
    fi
fi

# Check if cryptsetup is installed
if ! command -v cryptsetup &> /dev/null; then
    echo -e "${YELLOW}Warning: cryptsetup not found${NC}"
    echo "Installing cryptsetup..."
    if command -v apt-get &> /dev/null; then
        apt-get update && apt-get install -y cryptsetup
    elif command -v dnf &> /dev/null; then
        dnf install -y cryptsetup
    elif command -v pacman &> /dev/null; then
        pacman -S --noconfirm cryptsetup
    else
        echo -e "${RED}Error: Could not install cryptsetup. Please install it manually.${NC}" >&2
        exit 1
    fi
fi

echo "Step 1/5: Installing polkit policy..."
safe_install_file "$POLKIT_DIR/com.metahuman.luks.policy" "/usr/share/polkit-1/actions" "com.metahuman.luks.policy" "0644"
echo -e "${GREEN}✓ Policy installed${NC}"

echo "Step 2/5: Installing polkit rules..."
safe_install_file "$POLKIT_DIR/50-metahuman-luks.rules" "/etc/polkit-1/rules.d" "50-metahuman-luks.rules" "0644"
echo -e "${GREEN}✓ Rules installed${NC}"

echo "Step 3/5: Installing helper script..."
safe_install_file "$POLKIT_DIR/metahuman-luks-helper" "/usr/local/bin" "metahuman-luks-helper" "0755"
echo -e "${GREEN}✓ Helper script installed${NC}"

echo "Step 4/5: Creating metahuman group..."
if getent group metahuman > /dev/null 2>&1; then
    echo -e "${YELLOW}Group 'metahuman' already exists${NC}"
else
    groupadd metahuman
    echo -e "${GREEN}✓ Group created${NC}"
fi

echo "Step 5/5: Adding $ACTUAL_USER to metahuman group..."
if id -nG -- "$ACTUAL_USER" | tr ' ' '\n' | grep -Fxq "metahuman"; then
    echo -e "${YELLOW}User '$ACTUAL_USER' is already in metahuman group${NC}"
else
    usermod -aG metahuman -- "$ACTUAL_USER"
    echo -e "${GREEN}✓ User added to group${NC}"
fi

# Restart polkit to apply changes
echo ""
echo "Restarting polkit service..."
if systemctl is-active --quiet polkit; then
    systemctl restart polkit
    echo -e "${GREEN}✓ Polkit restarted${NC}"
else
    echo -e "${YELLOW}Polkit service not running (may be socket-activated)${NC}"
fi

echo ""
echo "=============================================="
echo -e "${GREEN}  Setup Complete!${NC}"
echo "=============================================="
echo ""
echo "IMPORTANT: You must log out and log back in for"
echo "the group membership to take effect."
echo ""
echo "After logging back in, MetaHuman OS will be able"
echo "to manage encrypted profiles automatically."
echo ""
echo "To verify the setup, run:"
echo "  id -Gn $ACTUAL_USER"
echo ""
echo "You should see 'metahuman' in the list."
echo ""
