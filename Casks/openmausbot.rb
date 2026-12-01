cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.187"
  sha256 arm:   "b8be7804cdb88557ff2aacf1b41324ea138c7cc91f17acf6f2f513d12d286a8b",
         intel: "ede5051d5a438aa22a5df1b7de397b891847ce731051e5ae9a4ce3c8dad40b69"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
