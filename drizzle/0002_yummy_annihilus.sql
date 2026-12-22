CREATE TABLE `sent_message` (
	`sentAt` integer PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`message` text NOT NULL,
	`discordUrl` text
);
