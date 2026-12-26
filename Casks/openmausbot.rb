cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.220"
  sha256 arm:   "8bd6b5bb78ad73e53215d9206692740b8ee901d219a7a2336f32749941c975cd",
         intel: "e967b0ac60a82e01d20bd0ba2dac2276a496b1da49fa97ddb7e4a051390fbbd6"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
