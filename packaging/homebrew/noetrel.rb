# Homebrew cask for the Mac app under the product's new name (T128): the same DMG as Casks/sara.rb,
# which stays. It lives in the tap repository farena-ai/homebrew-tap as Casks/noetrel.rb;
# scripts/update-packaging.ts fills version and sha256 from the release's SHA256SUMS.
#   brew install --cask farena-ai/tap/noetrel
cask "noetrel" do
  version "6.10.0"
  sha256 "77b3986464ab86a3d6754f9049e16ae8b3c85f70f0e5a718055bd3ef175f9b6c"

  url "https://github.com/farena-ai/noetrel/releases/download/v#{version}/Sara-#{version}.dmg",
      verified: "github.com/farena-ai/noetrel/"
  name "Noetrel"
  desc "Self-hosted AI companion harness and coding partner"
  homepage "https://sara.backstagecoding.com/"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: ">= :ventura"
  conflicts_with cask: "sara"

  app "Sara.app"

  # Her server runs as a login item of the app (SMAppService); stop it before the app is removed.
  uninstall launchctl: "com.backstagecoding.sara.server",
            quit:      "com.backstagecoding.sara.desktop"

  # `brew uninstall --zap` also deletes her data (memories, keys, chats). Back up first:
  # sara backup
  zap trash: [
    "~/Library/Application Support/Sara",
    "~/Library/Preferences/com.backstagecoding.sara.desktop.plist",
    "~/Library/Saved Application State/com.backstagecoding.sara.desktop.savedState",
  ]
end
