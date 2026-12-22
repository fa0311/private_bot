UPDATE `line_message` SET `message` = json_object('text', `message`, 'attachments', json_array());
--> statement-breakpoint
UPDATE `sent_message` SET `message` = json_object('text', `message`, 'attachments', json_array());
